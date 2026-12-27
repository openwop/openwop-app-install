// OpenWOP app — Azure deploy pack (Container Apps + PostgreSQL Flexible Server
// + Key Vault). Provisions the backend on Azure Container Apps with a
// user-assigned managed identity that wraps/unwraps the BYOK DEK via Key Vault
// (OPENWOP_BYOK_KMS_KEY=azure-keyvault:<key-url> — the Azure backend in
// backend/typescript/src/byok/kmsBackends.ts).
//
// Status: syntax-reviewed scaffold. NOT deployed live. Validate with
//   az bicep build --file main.bicep
//   az deployment group what-if --resource-group <rg> --template-file main.bicep
// before `az deployment group create`.

@description('Deployment region.')
param location string = resourceGroup().location

@description('Name prefix for all resources.')
param namePrefix string = 'openwop'

@description('Backend container image (push the root Dockerfile to ACR or a public registry).')
param image string

@description('PostgreSQL administrator login.')
param dbAdminUser string = 'openwop'

// ── Recovery tier (ADR 1201, deploy/RESTORE.md) ──
// One setting picks the database's recovery posture AND tells the app its tier
// (OPENWOP_RECOVERY_TIER), so the two start equal.
//   small-team  — zero extra spend: Burstable SKU, one zone, 7 days of backups
//                 (Flexible Server keeps point-in-time restore inside them).
//   production  — General Purpose SKU, zone-redundant HA (about 2x), 30 days.
@description('Recovery tier: small-team (no extra spend) or production (zone-redundant HA, 30 days of backups).')
@allowed(['small-team', 'production'])
param recoveryTier string = 'small-team'

@description('Days of automated database backups (point-in-time restore window), 7 to 35. 0 = the tier\'s value (7 small-team, 30 production). A value below the tier\'s floor is raised to it.')
@minValue(0)
@maxValue(35)
param dbBackupRetentionDays int = 0

@description('Keep a copy of the backups in the paired region. Can only be chosen when the server is created.')
param dbGeoRedundantBackup bool = false

@description('Database high availability. Empty = the tier\'s value (Disabled small-team, ZoneRedundant production). ZoneRedundant needs a non-Burstable SKU.')
@allowed(['', 'Disabled', 'SameZone', 'ZoneRedundant'])
param dbHighAvailabilityMode string = ''

@description('Put a CanNotDelete lock on the database server. On in every tier: it is free. Remove the lock to delete the server.')
param dbDeleteLock bool = true

var recoveryProduction = recoveryTier == 'production'
// No tier goes below its targets: an override can raise retention, not lower it
// under 30 days (production) or 7 days (small-team, ADR 1201 D2), and the
// production HA mode is always ZoneRedundant (Bicep has no plan-time refusal, so
// the floor is applied rather than checked).
var effectiveBackupRetentionDays = recoveryProduction
  ? max(30, dbBackupRetentionDays)
  : (dbBackupRetentionDays == 0 ? 7 : max(7, dbBackupRetentionDays))
var effectiveHaMode = recoveryProduction ? 'ZoneRedundant' : (empty(dbHighAvailabilityMode) ? 'Disabled' : dbHighAvailabilityMode)
// HA needs a non-Burstable SKU, so production moves to General Purpose.
var dbSku = recoveryProduction || effectiveHaMode != 'Disabled'
  ? { name: 'Standard_D2ds_v4', tier: 'GeneralPurpose' }
  : { name: 'Standard_B1ms', tier: 'Burstable' }

@description('PostgreSQL administrator password. MUST be URL-safe (it is embedded in the postgres:// DSN — no + / @ : ? #) AND meet Azure complexity (upper+lower+digit). A base64url value works: openssl rand -base64 24 | tr \'+/\' \'-_\'')
@secure()
param dbAdminPassword string

@description('Session cookie signing secret (32+ chars).')
@secure()
param sessionSecret string

@description('OPENWOP_DEPLOY_POSTURE: cookie-per-visitor | bearer-shared | auth.')
param deployPosture string = 'cookie-per-visitor'

@description('Comma-separated allowed SPA origins for CORS.')
param corsOrigins string = ''

@description('ADR 1242 — create the alert pass job, query rules and email action group (alerts.bicep). Off by default.')
param enableAlerts bool = false

@description('Where alerts are emailed. Required when enableAlerts is true.')
param alertEmail string = ''

@description('The alerts token (32+ chars; openssl rand -hex 32). Required when enableAlerts is true.')
@secure()
param alertsToken string = ''

@description('OPENWOP_BYOK_ENCRYPTION_KEY: 64 hex characters (openssl rand -hex 32). Key Vault wraps signed-in tenants\' secrets, but host-wide secrets (billing keys, OAuth client secrets) are sealed by this local key, and the app never generates one in production. Keep a copy outside Azure. Empty leaves it unset (ADR 1217 D1).')
@secure()
param byokEncryptionKey string = ''

@description('ADR 1219 D8 — create a storage account and a private container for media and file bytes, and point the app at it (OPENWOP_SURFACE_BLOB=azure). Off by default: a storage account is spend. Versioning and a lifecycle rule are not set here (ADR 1218 D3); see README.')
param enableBlobStorage bool = false

var dbName = 'openwop'

// ── Observability ────────────────────────────────────────────────────────────
resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${namePrefix}-logs'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

// ── Blob storage for media and file bytes (ADR 1219 D8), off by default ─────
// The app's Azure adapter signs with the account's shared key
// (OPENWOP_BLOB_AZURE_KEY), handed to the container app as a secret. Public
// access is off, and only HTTPS and TLS 1.2+ are accepted.
var blobAccountName = take('${toLower(replace(namePrefix, '-', ''))}${uniqueString(resourceGroup().id)}', 24)
var blobContainerName = 'media'

resource blobAccount 'Microsoft.Storage/storageAccounts@2023-05-01' = if (enableBlobStorage) {
  name: blobAccountName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = if (enableBlobStorage) {
  parent: blobAccount
  name: 'default'
  // ADR 1218 D3 (P6) — keep overwritten and deleted blobs as versions...
  properties: { isVersioningEnabled: true }
}

// ...for as long as the database keeps backups, so a restore from the oldest
// backup still finds the files its rows point at. One number for both.
resource blobVersionPolicy 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = if (enableBlobStorage) {
  parent: blobAccount
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          enabled: true
          name: 'noncurrent-versions-follow-backup-retention'
          type: 'Lifecycle'
          definition: {
            actions: { version: { delete: { daysAfterCreationGreaterThan: effectiveBackupRetentionDays } } }
            filters: { blobTypes: [ 'blockBlob' ] }
          }
        }
      ]
    }
  }
}

resource blobContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (enableBlobStorage) {
  parent: blobService
  name: blobContainerName
  properties: { publicAccess: 'None' }
}

// ── Managed identity for the container app (Key Vault crypto) ────────────────
resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${namePrefix}-id'
  location: location
}

// ── Key Vault + BYOK key ─────────────────────────────────────────────────────
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: '${namePrefix}-kv-${uniqueString(resourceGroup().id)}'
  location: location
  properties: {
    sku: { family: 'A', name: 'standard' }
    tenantId: subscription().tenantId
    enableRbacAuthorization: true
    enableSoftDelete: true
  }
}

resource byokKey 'Microsoft.KeyVault/vaults/keys@2023-07-01' = {
  parent: vault
  name: 'byok-wrap'
  properties: {
    kty: 'RSA'
    keySize: 3072
    keyOps: [ 'wrapKey', 'unwrapKey' ]
  }
}

// Built-in role: Key Vault Crypto User (wrap/unwrap, no key management).
var keyVaultCryptoUser = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '12338af0-0e69-4776-bea7-57ae8d297424')

resource vaultRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, identity.id, keyVaultCryptoUser)
  scope: vault
  properties: {
    roleDefinitionId: keyVaultCryptoUser
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// ── PostgreSQL Flexible Server ───────────────────────────────────────────────
resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2023-06-01-preview' = {
  name: '${namePrefix}-pg-${uniqueString(resourceGroup().id)}'
  location: location
  sku: dbSku
  properties: {
    version: '16'
    administratorLogin: dbAdminUser
    administratorLoginPassword: dbAdminPassword
    storage: { storageSizeGB: 32 }
    // Recovery (deploy/RESTORE.md). Flexible Server always keeps automated
    // backups and supports point-in-time restore inside this window.
    backup: {
      backupRetentionDays: effectiveBackupRetentionDays
      geoRedundantBackup: dbGeoRedundantBackup ? 'Enabled' : 'Disabled'
    }
    // The tier chooses the mode; HA forces the General Purpose SKU above.
    highAvailability: { mode: effectiveHaMode }
  }
}

// Deletion protection (ADR 1201: every tier). Flexible Server has no
// deletion-protection flag, so a management lock does the job.
resource pgDeleteLock 'Microsoft.Authorization/locks@2020-05-01' = if (dbDeleteLock) {
  name: '${pg.name}-no-delete'
  scope: pg
  properties: {
    level: 'CanNotDelete'
    notes: 'OpenWOP recovery tier (ADR 1201): remove this lock to delete the database server.'
  }
}

resource pgDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2023-06-01-preview' = {
  parent: pg
  name: dbName
}

// Allow Azure services (incl. Container Apps) to reach the server.
// PROD-HARDENING (CC-6): the 0.0.0.0 "AllowAzureServices" rule is an eval
// convenience — it admits ALL Azure tenants, not just this deployment. For
// production, remove this rule and use VNet integration + a Private Endpoint
// (delegated subnet) so the database is not reachable from the shared Azure
// backbone.
resource pgFirewall 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2023-06-01-preview' = {
  parent: pg
  name: 'AllowAzureServices'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

// ── Container Apps environment + app ─────────────────────────────────────────
resource caEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${namePrefix}-env'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
  }
}

// dbAdminPassword is embedded verbatim here, so it must be URL-safe (enforced by
// the param description's generation recipe — Bicep has no URL-encode function).
var storageDsn = 'postgres://${dbAdminUser}:${dbAdminPassword}@${pg.properties.fullyQualifiedDomainName}:5432/${dbName}?sslmode=require'

resource app 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${namePrefix}-backend'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: caEnv.id
    configuration: {
      // ACA ingress streams responses (no buffering) — SSE-safe.
      ingress: {
        external: true
        targetPort: 8080
        transport: 'http'
      }
      secrets: concat([
        { name: 'session-secret', value: sessionSecret }
        { name: 'storage-dsn', value: storageDsn }
      ], enableAlerts ? [{ name: 'alerts-token', value: alertsToken }] : [], empty(byokEncryptionKey) ? [] : [{ name: 'byok-encryption-key', value: byokEncryptionKey }], enableBlobStorage ? [{ name: 'blob-account-key', value: blobAccount.listKeys().keys[0].value }] : [])
    }
    template: {
      containers: [
        {
          name: 'backend'
          image: image
          resources: { cpu: json('0.5'), memory: '1Gi' }
          env: concat([
            { name: 'NODE_ENV', value: 'production' }
            { name: 'PORT', value: '8080' }
            { name: 'OPENWOP_DEPLOY_POSTURE', value: deployPosture }
            // ADR 1201 — the tier this server was provisioned at. Flexible Server
            // always keeps point-in-time restore inside the backup window.
            { name: 'OPENWOP_RECOVERY_TIER', value: recoveryTier }
            { name: 'OPENWOP_RECOVERY_PITR', value: 'true' }
            { name: 'OPENWOP_COOKIE_SECURE', value: 'true' }
            { name: 'OPENWOP_SURFACE_BACKEND', value: 'durable' }
            { name: 'OPENWOP_CORS_ORIGINS', value: corsOrigins }
            { name: 'OPENWOP_BYOK_KMS_KEY', value: 'azure-keyvault:${byokKey.properties.keyUriWithVersion}' }
            // DefaultAzureCredential picks up the user-assigned identity.
            { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
            { name: 'OPENWOP_SESSION_SECRET', secretRef: 'session-secret' }
            { name: 'OPENWOP_STORAGE_DSN', secretRef: 'storage-dsn' }
          ], enableAlerts ? [
            // ADR 1242 — declared only when alerts.bicep creates the delivery.
            { name: 'OPENWOP_ALERTS_TOKEN', secretRef: 'alerts-token' }
            { name: 'OPENWOP_ALERT_DELIVERY', value: 'azure-monitor' }
          ] : [], empty(byokEncryptionKey) ? [] : [
            // ADR 1217 D1 — seals host-wide secrets; Key Vault wraps tenant secrets.
            { name: 'OPENWOP_BYOK_ENCRYPTION_KEY', secretRef: 'byok-encryption-key' }
          ], enableBlobStorage ? [
            // ADR 1219 D8 — declared only when this template creates the account.
            { name: 'OPENWOP_SURFACE_BLOB', value: 'azure' }
            { name: 'OPENWOP_BLOB_AZURE_ACCOUNT', value: blobAccountName }
            { name: 'OPENWOP_BLOB_AZURE_CONTAINER', value: blobContainerName }
            { name: 'OPENWOP_BLOB_AZURE_KEY', secretRef: 'blob-account-key' }
          ] : [])
        }
      ]
      scale: { minReplicas: 1, maxReplicas: 3 }
    }
  }
}

module alerts 'alerts.bicep' = if (enableAlerts) {
  name: 'openwop-alerts'
  params: {
    namePrefix: namePrefix
    location: location
    workspaceId: logs.id
    environmentId: caEnv.id
    appName: app.name
    backendUrl: 'https://${app.properties.configuration.ingress.fqdn}'
    alertEmail: alertEmail
    alertsToken: alertsToken
  }
}

output backendUrl string = 'https://${app.properties.configuration.ingress.fqdn}'
output byokKeyUri string = byokKey.properties.keyUriWithVersion
output blobAccount string = enableBlobStorage ? blobAccountName : ''
