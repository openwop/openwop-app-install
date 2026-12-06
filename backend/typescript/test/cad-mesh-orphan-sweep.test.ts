/**
 * RI-11 — CAD mesh bytes survive the ADR 0579 media orphan sweep.
 *
 * `cad:mesh` stores its bytes on the durable media byte lane but has no
 * `media:asset` library row, so before this fix the sweep (which runs once an
 * operator arms an `internal` retention window) saw every mesh's bytes as
 * unreferenced and reclaimed them past the 7-day grace, while the mesh row kept
 * pointing at them. The CAD feature now declares its mesh tokens through
 * `registerExternalByteRefProvider`, and the sweep loads that module itself
 * (the same structural load guarantee profiles has).
 *
 * Sabotage: drop the CAD provider and the mesh's bytes are reclaimed; return
 * another tenant's tokens and a true orphan in this tenant is still reclaimed
 * (the orphan assertion pins that the provider does not shield everything).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { createApp } from '../src/index.js';
import * as mediaStorage from '../src/features/media/mediaStorage.js';
import { sweepOrphanedMediaBytes } from '../src/features/media/erasure.js';
import { createMeshAsset } from '../src/features/cad/meshAssets.js';
import { emitCanonicalStl } from '../src/features/cad/meshCodec.js';

const T = 'tenant-cad-mesh-sweep';
let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', res); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('RI-11 — the media orphan sweep spares CAD mesh bytes', () => {
  it('keeps a stored mesh\'s bytes and still reclaims a true orphan', async () => {
    const stl = emitCanonicalStl(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]));
    const { asset } = await createMeshAsset({
      tenantId: T, contentBase64: Buffer.from(stl).toString('base64'), sourceFormat: 'stl', dropped: [], name: 'part', createdBy: 'u-1',
    });
    const orphan = await mediaStorage.put(T, { owner: { orgId: T }, contentBase64: Buffer.from('orphan-bytes').toString('base64'), contentType: 'application/octet-stream' });

    await sweepOrphanedMediaBytes(T, Date.now() + 8 * 24 * 60 * 60 * 1000);

    const refs = (await mediaStorage.listRefs(T)).map((r) => r.storageRef);
    expect(refs).toContain(asset.storageRef);
    expect(refs).not.toContain(orphan.storageRef);
  });
});
