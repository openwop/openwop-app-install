/**
 * `profiles` namespace — user-facing copy for the Profiles feature (My Profile,
 * Team directory, and the profile tabs — ADR 0005 / ADR 0025).
 * Feature-self-contained: every profiles string lives here. Generic actions/
 * states are reused from the `common` namespace via `t('common:…')` and are NOT
 * duplicated. Plural keys use i18next `_one`/`_other` suffixes.
 */
export const messages = {
  directoryFailedTitle: 'Could not load the team directory',
  directoryFailedBody: 'This is a failed read, not an empty directory — it does not mean your teammates have no profiles.',
  directoryRetry: 'Try again',
  // ── My Profile page chrome ────────────────────────────────────────────
  eyebrow: 'Platform',
  title: 'My Profile',
  lede: 'Your self-service profile. Visible to your team in the directory.',
  profileFailedTitle: 'Could not load your profile',
  profileFailedBody: 'This is a failed read — your profile is intact on the server.',
  boardFailedTitle: 'Could not load your board',
  boardFailedBody: 'This is a failed read, not an empty board.',
  activityFailedTitle: 'Could not load your activity',
  activityFailedBody: 'This is a failed read, not an empty feed — it does not mean you have no activity.',
  retry: 'Try again',

  // Tabs
  tabProfile: 'Profile',
  tabBoard: 'My Board',
  tabWorkflows: 'Assigned workflows',
  tabSchedules: 'Schedules',
  tabActivity: 'Activity',
  tabConnections: 'Connections',
  tabTwin: 'Who can recall my memory',
  featureTabReadFailedTitle: 'We couldn\'t check whether this section is on',
  featureTabReadFailedBody: 'The workspace\'s feature settings did not load. Try again to show it.',

  // Identity card
  avatarAlt: 'avatar',
  youFallback: 'You',
  verified: 'Verified',
  emailUnverified: 'Email unverified',
  completenessLabel: 'Profile completeness: {{percent}}',
  upload: 'Upload',
  uploading: 'Uploading…',

  // Portfolio (PROF-UX-4)
  portfolioTitle: 'Portfolio',
  portfolioHint: 'Work images shown on your card in the team directory.',
  portfolioEmpty: 'No portfolio images yet. Add one to show your work.',
  addPortfolioImage: 'Add image',
  removePortfolioImageN: 'Remove portfolio image {{index}}',
  portfolioImageAlt: 'Portfolio image',
  portfolioImageUnavailable: 'Image unavailable',
  portfolioAdded: 'Portfolio image added.',
  portfolioAddFailed: 'Could not add the portfolio image.',
  portfolioRemoved: 'Portfolio image removed.',
  portfolioRemoveFailed: 'Could not remove the portfolio image.',

  // Details fields
  details: 'Details',
  yourName: 'Your name',
  yourNamePlaceholder: 'e.g. Jordan Rivera',
  preferredNameLabel: 'Preferred name',
  preferredNamePlaceholder: 'e.g. David',
  preferredNameHint: 'What agents should call you. Defaults to your first name.',
  jobTitleLabel: 'Job title',
  jobTitlePlaceholder: 'Staff Engineer',
  departmentLabel: 'Department',
  departmentPlaceholder: 'Platform',
  bioLabel: 'Bio',
  bioPlaceholder: 'A short bio…',
  equipmentLabel: 'Equipment (comma-separated)',
  equipmentPlaceholder: 'laptop, camera',
  interestsLabel: 'Interests (comma-separated)',
  interestsPlaceholder: 'protocols, distributed systems',
  timezoneLabel: 'Timezone',
  timezonePlaceholder: 'America/New_York',
  hoursLabel: 'Hours / week',
  hoursPlaceholder: '40',
  availabilityLabel: 'Availability',
  availabilityNone: '—',
  saveDetails: 'Save details',

  // Skills card
  skills: 'Skills',
  skillsHint: 'Endorsements from teammates are preserved when you edit a skill you keep.',
  skillPlaceholder: 'Skill',
  skillNameAria: 'Skill name',
  proficiencyAria: 'Proficiency level (1–5)',
  proficiencyLevel1: '1 — Beginner',
  proficiencyLevel2: '2 — Developing',
  proficiencyLevel3: '3 — Proficient',
  proficiencyLevel4: '4 — Advanced',
  proficiencyLevel5: '5 — Expert',
  removeSkillLabel: 'Remove skill {{name}}',
  endorsedCount: '{{count}} endorsed',
  addSkill: 'Add skill',
  saveSkills: 'Save skills',

  // Board intro (rich — numbered <0><1><2> are <strong> spans)
  boardIntro: '<0>Your board.</0> New work arrives in <1>To Do</1>. <2>Drag a card</2> between lanes to move it along — dropping a card into a trigger lane runs its workflow on your behalf.',

  // ── Toasts (My Profile) ───────────────────────────────────────────────
  hoursRangeError: 'Hours / week must be a number between 0 and 168.',
  profileSaved: 'Profile saved.',
  saveFailed: 'Save failed.',
  skillsSaved: 'Skills saved.',
  saveSkillsFailed: 'Saving skills failed.',
  avatarMustBeImage: 'Avatar must be an image.',
  avatarUpdated: 'Avatar updated.',
  avatarUploadFailed: 'Avatar upload failed.',
  avatarRemoved: 'Avatar removed.',
  avatarRemoveFailed: 'Could not remove avatar.',

  // ── Activity tab ──────────────────────────────────────────────────────
  noActivityTitle: 'No activity yet',
  noActivityBody: 'Run a workflow from My Board or a schedule, and your activity — with outcomes and timestamps — will appear here.',
  sourceHeartbeat: 'picked up a task',
  sourceSchedule: 'ran on a schedule',
  sourceKanban: 'started a workflow from a card',
  sourceApproval: 'ran an approved proposal',
  activityLine: 'You {{source}} · ',
  ranIn: ' · ran in {{duration}}',
  chained: 'chained',
  chainedTitle: 'Caused by an upstream trigger',
  viewRun: 'view run',
  runStatusTitle: 'Run {{status}}',
  truncatedNote: 'Showing your most recent activity. Older runs may exist beyond this window.',

  // Status chips
  statusCompleted: 'Completed',
  statusFailed: 'Failed',
  statusRunning: 'Running',
  statusSuspended: 'Suspended',

  // ── Workflows tab ─────────────────────────────────────────────────────
  workflowStarted: 'Started {{name}} · ',
  viewRunAction: 'View run',
  noWorkflowsTitle: 'No workflows assigned yet',
  noWorkflowsBody: 'Assign one from the library below to build your portfolio — the work you (or your assistant) run.',
  workflowsPortfolioLead: 'Your workflow portfolio — the work you own. Each card explains what it does; run it now or drop a card into a trigger lane on <0>My Board</0> to fire it.',
  localWorkflowPurpose: 'Local workflow — assigned to you.',
  localOnlyWarning: 'Local-only — register on the host before it can run from a board or schedule.',
  running: 'Running…',
  runNow: 'Run now',
  unassign: 'Unassign',
  assignAWorkflow: 'Assign a workflow',
  workflowToAssignLabel: 'Workflow to assign',
  chooseWorkflow: 'Choose a workflow from the library…',
  assignWorkflow: 'Assign workflow',
  createFromTemplate: 'Create from template',

  // ── Schedules tab ─────────────────────────────────────────────────────
  schedulesEmptyBody: 'Create one below to run a workflow from your portfolio on a cadence.',
  schedulesHelper: 'Cadence shown in {{tz}}. Schedules fire automatically on this cadence (a background daemon), or immediately with “Run now”.',
  schedulesNoWorkflowsHint: 'Assign a workflow in the <0>Assigned workflows</0> tab first, then schedule it here.',

  // ── Team directory page ───────────────────────────────────────────────
  teamEyebrow: 'Platform',
  teamTitle: 'Team directory',
  teamLede: "Everyone's profile in this tenant. Endorse a teammate's skill.",
  loadDirectoryFailed: 'Failed to load the directory.',
  endorsementFailed: 'Endorsement failed.',
  unnamedTeammate: 'Unnamed teammate',

  // Toolbar
  searchPlaceholder: 'Search by name, role, skill…',
  searchAriaLabel: 'Search the team directory',
  filterGroup: 'Filter the team directory',
  filterDepartmentAria: 'Filter by department',
  allDepartments: 'All departments',
  clearFilters: 'Clear filters',
  countFiltered: '{{shown}} of {{total}}',
  countPeople_one: 'person',
  countPeople_other: 'people',

  // States
  noProfilesTitle: 'No profiles yet',
  noProfilesBody: 'Profiles appear here as teammates fill them in.',
  noMatchesTitle: 'No matches',
  noMatchesBody: 'Nobody matches "{{query}}". Try a different name, role, or skill.',
  noMatchesBodyGeneric: 'No teammates match the current filters.',

  // Availability labels
  availabilityAvailable: 'Available',
  availabilityBusy: 'Busy',
  availabilityAway: 'Away',

  // Card chips & meta
  emailVerifiedTitle: 'Email verified',
  youChip: 'You',
  hoursPerWeek: ' · {{hours}}h/wk',
  emptyProfileSelf: "You haven't filled in your profile yet.",
  emptyProfileOther: "Hasn't filled in their profile yet.",
  interestsPrefix: 'Interests: {{list}}',

  // Skill endorse affordance
  cannotEndorseOwn: 'You cannot endorse your own skill',
  endorseIdentityUnknown: 'Endorsing is unavailable — we could not confirm which profile is yours',
  removeEndorsement: 'Remove your endorsement',
  endorseSkill: 'Endorse this skill',

  // Self footer
  completenessAria: 'Your profile completeness',
  editProfile: 'Edit profile',
  actionFailed: 'Something went wrong. Please try again.',

  // ── Feature loop 2026-09 it.3 (PROF-UX-8 / 13 / 14 / 15) ─────────────
  profileTabsAria: 'Profile sections',
  portfolioMustBeImage: 'Portfolio image must be an image.',
  imageTooLarge: 'That image is too large (max {{mib}} MiB).',
  workflowAssigned: 'Workflow assigned.',
  workflowUnassigned: 'Workflow unassigned.',
  // PROF-UX-14 render slot — the meter's "what next" caption, from `completenessMissing`.
  completenessNext: 'Next: add {{items}}',
  fieldAvatar: 'Avatar',
  fieldEquipment: 'Equipment',
  fieldInterests: 'Interests',

  // ADR 0888 D1 — the workspace directory is opt-in per person
  wsShareTitle: 'Who appears here',
  wsShareBodyNotShared: 'This workspace lists only the people who chose to share their profile with it. Yours is not shared here.',
  wsShareBodyShared: 'This workspace lists only the people who chose to share their profile with it. Yours is shared here.',
  wsShareAction: 'Share my profile here',
  wsUnshareAction: 'Stop sharing here',
  wsShareFailed: 'Could not update sharing. Try again.',
  wsNoSharedTitle: 'Nobody has shared a profile here yet',
  wsNoSharedBody: 'People in this workspace appear once they share their profile with it.',
  wsTruncated: 'Showing the first {{count}} people.',
  wsEndorseHomeOnly: 'Endorsing isn’t available in shared workspaces yet.',
  wsShareDisclosure: 'Members of {{workspace}} will see your name, photo, title, bio, location, links, skills and availability. You can stop sharing at any time.',
  wsShareDisclosureUnnamed: 'Members of this workspace will see your name, photo, title, bio, location, links, skills and availability. You can stop sharing at any time.',
  wsSharedToast: 'Your profile is now shared with this workspace.',
  wsUnsharedToast: 'Your profile is no longer shared with this workspace.',
  wsNoSharedBodyMine: 'Your profile is shared here. Others appear once they share theirs.',
  // Campaign Studio PRO-01 / PRO-07 — growth interests on the profile.
  growthInterestsLabel: "Growth interests (comma-separated)",
  growthInterestsPlaceholder: "video editing, paid social",
  growthInterestsHint: "Skills you want to build. Staffing suggestions prefer these when matching work to you, and your teammates can see them.",
  growthPrefix: "Wants to grow in: {{list}}",
} as const;
