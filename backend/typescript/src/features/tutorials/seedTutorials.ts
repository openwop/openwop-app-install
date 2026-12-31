/**
 * ADR 0488 D3 — the SEED tutorials: the shipped English library, and the
 * DEGRADED-MODE FLOOR that keeps `/tutorials` alive when the `entities` kernel
 * is off (it defaults OFF; `/tutorials` is deliberately always-on).
 *
 * GENERATED, NOT HAND-COPIED. This content was mechanically dumped from the
 * frontend's authored modules (`features/tutorials/content/*.ts`) so the two
 * cannot disagree at birth, and `tutorial-seed-drift.test.ts` pins them so they
 * cannot drift afterwards. P4/P5 retires the frontend copy; until then the
 * ratchet is what makes the temporary duplication safe.
 *
 * `seedVersion` is CODE-OWNED (never editable through a tenant surface). Bump it
 * when editing a tutorial here. Readers then serve the new text in place of any
 * workspace copy that has NOT been customized (`ext.customizedAt`), and the next
 * seed run rewrites that copy; tenant edits are left intact. The bump is enforced
 * by `seed-content-version-ratchet.test.ts`.
 */

export type TutorialCategory = 'getting-started' | 'build' | 'marketing' | 'commerce';
export type TutorialDifficulty = 'beginner' | 'intermediate' | 'advanced';

/** One `run:{chainId,nodeId}` binding — ADR 0488 D1, the narrative→spine seam.
 *  The narrative NEVER contains an action; the chain NEVER contains a paragraph. */
export interface TutorialRunBinding {
  chainId: string;
  nodeId?: string;
}

export interface SeededTutorialStep {
  id: string;
  title: string;
  content: unknown[];
  /** Legacy whole-walkthrough link (ADR 0490). Superseded per-step by `run`. */
  walkthroughId?: string;
  run?: TutorialRunBinding;
}

export interface SeededTutorialPhase {
  number: number;
  title: string;
  description?: string;
  goal?: string;
  outcome?: string;
  /** ADR 0488 D2 — this phase's sub-chain, run by "Show me this phase". */
  chainId?: string;
  steps: SeededTutorialStep[];
}

export interface SeededTutorial {
  id: string;
  category: TutorialCategory;
  title: string;
  description: string;
  hero: { title: string; subtitle: string };
  goal?: string;
  learningObjectives?: string[];
  prerequisites?: string[];
  surfaces?: string[];
  requiresSeed?: string;
  estimatedMinutes?: number;
  difficulty?: TutorialDifficulty;
  phases: SeededTutorialPhase[];
  seedVersion: string;
}

/** Bump a tutorial's `seedVersion` when you edit it (see the module docblock). */
export const SEED_TUTORIALS: SeededTutorial[] = [
  {
    "id": "connect-your-ai",
    "category": "getting-started",
    "title": "Connect Your AI",
    "description": "Bring your own AI provider key, pick your models, and have your first grounded conversation with an agent.",
    "hero": {
      "title": "Connect Your AI",
      "subtitle": "From a fresh workspace to your first agent conversation"
    },
    "goal": "Set up the AI layer everything else builds on: your own provider credential (BYOK), model selection, and the one chat that drives every AI feature in the product.",
    "learningObjectives": [
      "Understand the managed free tier vs bring-your-own-key",
      "Add a provider API key on the Keys page",
      "Choose models on the Models page",
      "Start a conversation and talk to an agent"
    ],
    "prerequisites": [
      "An API key from your AI provider (or use the managed tier to start)"
    ],
    "estimatedMinutes": 15,
    "difficulty": "beginner",
    "surfaces": [
      "/keys",
      "/models"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Managed Tier vs Your Own Key",
        "goal": "Know which tier you are on and why BYOK matters.",
        "outcome": "You know where your AI calls run and who pays for them.",
        "steps": [
          {
            "id": "1.1",
            "title": "The two tiers",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Managed tier",
                    "desc": "Try-it-free calls through the host’s pooled key — capped, great for a first look"
                  },
                  {
                    "label": "BYOK",
                    "desc": "Your own provider credential — your models, your budgets, held host-side and never exposed to the browser"
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Keys never leave the server",
                "body": "BYOK credentials are stored host-side and used server-to-provider. They never appear in page source, chat transcripts, or exports."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "chainId": "tutorial.connect-your-ai.phase-2",
        "title": "Add Your Provider Key",
        "goal": "Register the credential.",
        "outcome": "The chat unlocks with your own provider.",
        "steps": [
          {
            "id": "2.1",
            "title": "The Keys page",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open the **Keys** page and add your provider’s API key (OpenAI, Anthropic, Google — whichever you use)."
                  },
                  {
                    "text": "If a chat ever answers with **“this provider requires a BYOK credential”**, this page is where you fix it."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "chainId": "tutorial.connect-your-ai.phase-3",
        "title": "Pick Your Models",
        "goal": "Choose which model answers each turn.",
        "outcome": "Chat turns route to the model you chose.",
        "steps": [
          {
            "id": "3.1",
            "title": "The Models page",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open **Models** — choose which model answers chat turns, and see which models your team rates highest."
                  },
                  {
                    "text": "You can change the model per conversation later; this sets the default."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "chainId": "tutorial.connect-your-ai.phase-4",
        "title": "Your First Conversation",
        "goal": "Talk to the product.",
        "outcome": "A saved conversation with a real answer.",
        "steps": [
          {
            "id": "4.1",
            "title": "Say hello",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open the **Chat** tab and ask something real — conversations persist, stream live, and can run workflows."
                  },
                  {
                    "text": "Pick an **agent** to scope the conversation: agents bring their own tools and personas (the Funnel Architect, the Promotions Manager, your workspace’s own roster)."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "One chat, everywhere",
                "body": "Every “talk to AI” surface in the product is the SAME chat, scoped to an agent — skills you learn here apply everywhere."
              }
            ]
          }
        ]
      },
      {
        "number": 5,
        "title": "Where AI Shows Up Next",
        "goal": "See the surface area you just unlocked.",
        "outcome": "You know what to try next.",
        "steps": [
          {
            "id": "5.1",
            "title": "The map",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Workflows",
                    "desc": "AI nodes inside durable, replayable automations"
                  },
                  {
                    "label": "Agents",
                    "desc": "Personas with tools, schedules, and memory"
                  },
                  {
                    "label": "Campaign Studio",
                    "desc": "AI-generated briefs, channel content, and ads"
                  },
                  {
                    "label": "Funnels",
                    "desc": "The Funnel Architect proposes conversion experiments"
                  }
                ]
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Provider key added"
                  },
                  {
                    "label": "Default model chosen"
                  },
                  {
                    "label": "First conversation saved"
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.5.0"
  },
  {
    "id": "campaign-studio-first-brief",
    "category": "marketing",
    "title": "Campaign Studio: Your First Brief",
    "description": "Create a campaign brief, the container for product, persona and channels, then find where it becomes a campaign. Watch it happen, or follow along.",
    "hero": {
      "title": "Your First Campaign Brief",
      "subtitle": "Read the steps, or press “Show me this phase” and let the app drive"
    },
    "goal": "Learn the brief → campaign flow in Campaign Studio, with the option to watch a guided walkthrough perform each step.",
    "learningObjectives": [
      "Open a new campaign brief",
      "Name and create it",
      "Find where a brief becomes a campaign"
    ],
    "prerequisites": [
      "The features “Personas & Campaign Brief” and “Campaign Studio — orchestration” turned on by a workspace admin",
      "An organization (a client) you may edit",
      "For “Show me this phase”: guided walkthroughs turned on, and the sample walkthrough set up by an admin"
    ],
    "estimatedMinutes": 5,
    "difficulty": "beginner",
    "surfaces": [
      "/campaign-brief"
    ],
    "phases": [
      {
        "number": 1,
        "chainId": "walkthrough.campaign-studio.first-brief",
        "title": "Brief → Campaign",
        "goal": "Create your first brief and see where it becomes a campaign.",
        "outcome": "You have a brief, and you know where campaigns come from.",
        "steps": [
          {
            "id": "1.1",
            "title": "Create a brief, guided",
            "content": [
              {
                "type": "callout",
                "variant": "info",
                "title": "Press “Show me this phase”",
                "body": "The guided walkthrough opens a new brief, pauses for you to name it, creates it, checks that your workspace has a brief, and ends at the Campaign Studio home, which lists every campaign and brief. Each step is spotlighted and narrated. Prefer to do it yourself? Follow the steps below."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu. Under “Library”, press “Personas”, choose the “Briefs” tab and press “New brief”."
                  },
                  {
                    "text": "Choose the “Organization” and type a “Campaign name”, then press “Create”. The brief opens with the status “Draft”. For a practice brief, start the name with the word Walkthrough so it is easy to find and delete later."
                  },
                  {
                    "text": "Go back to Campaign Studio. Under “Campaigns”, find your brief in “Briefs with no campaign yet” and press its name. Its draft campaign is created and opens at the Brief step."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "What next",
                "body": "To fill the brief in, follow “Campaign Studio: Campaign Briefs”. A quicker start next time: “New campaign” on the Campaign Studio home creates the brief and its campaign together."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.8.0"
  },
  {
    "id": "campaign-studio-review-to-results",
    "category": "marketing",
    "title": "Campaign Studio: Review, Launch and Measure",
    "description": "Take a campaign from its drafts to its results: decide what is waiting, pass the launch checklist, read the numbers, and recover when a draft is rejected or a campaign is paused.",
    "hero": {
      "title": "From Drafts to Results",
      "subtitle": "What each campaign step asks of you, and what to do when one stops"
    },
    "goal": "Learn to read a campaign page: its six steps, the one next action, where decisions wait, what launching does and does not do, and how to get a stopped campaign moving again.",
    "learningObjectives": [
      "Read the six campaign steps and the next action",
      "Decide the drafts that are waiting for you",
      "Pass the launch checklist and know what launching publishes",
      "Read results against the campaign goal",
      "Recover from a rejected draft or a paused campaign"
    ],
    "prerequisites": [
      "The feature “Campaign Studio — orchestration” turned on by a workspace admin",
      "To launch: the feature “Campaign autopilot” turned on",
      "A campaign with a brief (see “Campaign Studio: Your First Brief”)"
    ],
    "estimatedMinutes": 12,
    "difficulty": "intermediate",
    "surfaces": [
      "/campaign-studio/campaigns"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Read the campaign page",
        "description": "This tutorial is the map of a campaign. Each step also has its own tutorial with every control: the Plan, Create, Review, Launch and Measure steps.",
        "goal": "Know where a campaign stands and what it needs next.",
        "outcome": "You can tell at a glance which step needs you.",
        "steps": [
          {
            "id": "1.1",
            "title": "The six steps",
            "content": [
              {
                "type": "prose",
                "text": "Every campaign moves through the same six steps: Brief, Plan, Create, Review, Launch and Measure. Each step shows one state: Not started, In progress, Needs you, Done or Unknown."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio and open a campaign from the list."
                  },
                  {
                    "text": "Find the numbered row of steps under the page title and read the state of each step."
                  },
                  {
                    "text": "Look for “Next:” in the bar at the bottom. It names the single action that moves the campaign forward, such as “Set the goal”, “Draft the channels” or “Decide what is waiting”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "“Unknown” is not “Done”",
                "body": "A step shows Unknown when the page could not read what it needs. Nothing is assumed. Reload the page; if it stays Unknown, press “Overview”, which says what could not be read."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Set the goal",
            "content": [
              {
                "type": "prose",
                "text": "Results are measured against the goal. The Plan step finishes once the campaign has a goal and a production plan, which a full run with the Strategist or Autopilot writes."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On the Plan step, in “Campaign goal”, choose a metric (for example leads, purchases or revenue) and enter a target above zero."
                  },
                  {
                    "text": "Add a date if the goal has a deadline, then press “Set goal”."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Review the drafts",
        "goal": "Approve or reject what the campaign produced.",
        "outcome": "Nothing is waiting, and every channel is approved or sent back.",
        "steps": [
          {
            "id": "2.1",
            "title": "Find what is waiting",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On the Create step, in “Channel drafts”, read each channel’s state: Not started, Drafting, Awaiting review, Approved, Rejected or Stopped before approval."
                  },
                  {
                    "text": "Press “Review it” on a channel that is waiting."
                  },
                  {
                    "text": "On the Review step, “Waiting for a decision” lists the drafts and steps on this campaign that need a person."
                  },
                  {
                    "text": "Press “Open the inbox” to see everything waiting across your workspace, including page and email approvals raised by a launch."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Who decides",
                "body": "Channel drafts always wait for a person, and you may approve one you started. The campaign’s review policy covers the core message and the steps after drafting: there, nobody can approve their own request unless they are the only admin."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Approve or reject",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read the draft, then approve it or reject it. To give a reason, reject single items on the Create step first."
                  },
                  {
                    "text": "An approved channel moves on. A rejected one shows “Rejected” on its card on the Create step, with a button to run the channel again."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Approving is not publishing",
                "body": "Approval turns a draft into a draft page, draft emails, a paused ad campaign or a document in the place that owns it. It does not put anything in front of customers; that happens at launch."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Launch",
        "goal": "Clear the checklist and launch knowing exactly what goes live.",
        "outcome": "The campaign is launched, and you know what still needs a person.",
        "steps": [
          {
            "id": "3.1",
            "title": "Pass the launch checklist",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On the Launch step, read “Launch checklist”. Each line is Ready, Missing, Recommended or Advice."
                  },
                  {
                    "text": "Fix every line marked “required before launch”. Use the “Fix” link on a line to go where it is fixed."
                  },
                  {
                    "text": "Recommended and Advice lines do not block the launch. Read them anyway."
                  }
                ]
              }
            ]
          },
          {
            "id": "3.2",
            "title": "What launching does",
            "content": [
              {
                "type": "prose",
                "text": "Pressing “Launch campaign” does not publish everything at once. It raises approvals, and each approval puts one thing out."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "If paused ads exist on an ad platform, launching asks for spend approval and then turns them on."
                  },
                  {
                    "text": "Launching then submits your pages and emails for approval in the inbox. Approving a page publishes it; approving an email sends it."
                  },
                  {
                    "text": "Social posts stay a document for you to post, and text messages stay templates."
                  },
                  {
                    "text": "Open “Launch state” to see what each channel produced and, once ads exist, what turned them on or paused them and the platform’s last reported state."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Choose the ad account before you approve ads",
                "body": "Paused ads exist only if an ad account was chosen under “Where approved ads go” on the Plan step before the ad copy was approved. Otherwise approved ads are a document: use “Download for upload” on the Create step to upload them yourself."
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Measure",
        "goal": "Read the campaign’s numbers against its goal.",
        "outcome": "You know whether the campaign is on pace, and where to ask why.",
        "steps": [
          {
            "id": "4.1",
            "title": "Read the results",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On the Measure step, read “Results”."
                  },
                  {
                    "text": "Read what was spent against the budget, and the goal line against the target you set."
                  },
                  {
                    "text": "If Results asks for it, ask a workspace admin to turn on Campaign Connectors: spend, orders and return come from there."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "No results yet?",
                "body": "Results appear once the ads have run and their numbers have synced or been imported. An empty panel right after launch is normal."
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Ask why",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "If Campaign Intelligence is on, press “Ask the Analyst” to open the chat with the Analyst."
                  },
                  {
                    "text": "Name the campaign and ask a specific question, such as which channel is behind the goal and by how much."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 5,
        "title": "Recover",
        "goal": "Get a stopped campaign moving again without guessing.",
        "outcome": "You can handle a rejected draft, a paused campaign and a run that ended early.",
        "steps": [
          {
            "id": "5.1",
            "title": "A draft was rejected",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On the Create step, find the channel marked “Rejected” and press the button that runs it again. Say how the new draft should differ."
                  },
                  {
                    "text": "The channel is drafted again and returns to “Awaiting review”. Decide it as before."
                  }
                ]
              }
            ]
          },
          {
            "id": "5.2",
            "title": "A campaign is paused",
            "content": [
              {
                "type": "prose",
                "text": "A paused campaign sends no marketing email or texts, posts nothing and starts no ads. Email broadcasts are kept, not sent."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Check the campaign’s status. If it reads Paused and the earlier steps are done, the next action is “Resume the campaign”."
                  },
                  {
                    "text": "Set the campaign’s status to Live to resume it. Held emails can send again, but ads stay paused: turn them on from the Launch step or on the ad platform."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Check the ads when you stop a campaign",
                "body": "Pausing or archiving a campaign then pauses its ads. If a pause could not be confirmed for an ad, the page names that ad and says why. Pause it on the platform yourself; it may still be running. Setting a campaign to Completed does not pause its ads."
              }
            ]
          },
          {
            "id": "5.3",
            "title": "A run ended early or looks wrong",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On the Create step, a channel that ended without a decision shows “Stopped before approval”. Press “Open the run” to see which step stopped."
                  },
                  {
                    "text": "Under “Command” on the Create step, press “Show graph” on a finished run. “Replay this run” repeats it without spending, sending or publishing anything, and tells you whether every step gave the same result."
                  }
                ]
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Goal set"
                  },
                  {
                    "label": "Nothing waiting for a decision"
                  },
                  {
                    "label": "Launch checklist clear"
                  },
                  {
                    "label": "Launch approvals decided in the inbox"
                  },
                  {
                    "label": "Results read against the goal"
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.2.0"
  },
  {
    "id": "campaign-studio-home",
    "category": "marketing",
    "title": "Campaign Studio: Home and the Campaign List",
    "description": "Find your way around Campaign Studio: start a campaign, see what is waiting on you, follow every campaign on its six steps, and reach the Library.",
    "hero": {
      "title": "The Campaign Studio Home",
      "subtitle": "One page that shows what needs you and where everything else lives"
    },
    "goal": "Learn to start a campaign, act on what is waiting, find any campaign, and reach the Library pages from the home.",
    "learningObjectives": [
      "Start a campaign from the home",
      "Act on what is waiting for you",
      "Filter campaigns and read a campaign row",
      "Open each Library page",
      "Finalize a brief or delete a campaign from the Campaigns page"
    ],
    "prerequisites": [
      "Campaign Studio in your menu (it shows when at least one campaign page is turned on)",
      "To create campaigns: the features “Campaign Studio — orchestration” and “Personas & Campaign Brief” turned on by a workspace admin",
      "Permission to edit the client you create a campaign for"
    ],
    "estimatedMinutes": 10,
    "difficulty": "beginner",
    "surfaces": [
      "/campaign-studio",
      "/campaigns"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Start a campaign",
        "goal": "Create a campaign and land on its first step.",
        "outcome": "A new campaign is open at the Brief step.",
        "steps": [
          {
            "id": "1.1",
            "title": "Create a campaign",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu."
                  },
                  {
                    "text": "If the page says “No campaign list here yet”, the campaign list is turned off. Ask a workspace admin to turn on “Campaign Studio — orchestration”."
                  },
                  {
                    "text": "Under “Start a campaign”, type a “Campaign name” if you have one, and press “New campaign”."
                  },
                  {
                    "text": "In the dialog, choose the “Client”, check the “Campaign name” and optionally fill in “Product”."
                  },
                  {
                    "text": "Press “Create campaign”. It stays greyed out until there is a name and a client."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "What gets created",
                "body": "The brief and its campaign are created together, and the campaign opens at the Brief step. No message confirms it; the new page is the confirmation."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "If it does not work",
                "body": "If the dialog says “Your clients could not be loaded.”, press “Retry”. If it says “The campaign could not be created. Try again.”, the dialog stays open with what you typed: press “Create campaign” again."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Or ask the Strategist",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Ask the Strategist” to open the main chat with the Campaign Strategist, and describe the campaign you want."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "See what needs you",
        "goal": "Clear the items that are waiting on a person.",
        "outcome": "The section reads “Nothing is waiting on you.”",
        "steps": [
          {
            "id": "2.1",
            "title": "Work through “Needs you”",
            "content": [
              {
                "type": "prose",
                "text": "Each card names a campaign, the step that needs you (usually “Brief”, “Create” or “Review”) and why."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press the button on a card. It is named after the step, such as Open Brief or Open Review, and opens the campaign there. A card with a decision waiting opens the Review step."
                  },
                  {
                    "text": "Press “Open the inbox” to see every decision waiting across your workspace."
                  },
                  {
                    "text": "If Campaign operations is turned on and a client request is waiting, a “Client requests” section also appears. Its cards say “Answer a question” or “Send for review”. Press “Open request” to go to that request in Operations."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "A failed check is not an empty list",
                "body": "If the page says it could not check what is waiting on you, press “Retry”. Do not read it as nothing waiting."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Find a campaign",
        "goal": "Read the campaign list and open the right step.",
        "outcome": "You can tell where any campaign stands from its row.",
        "steps": [
          {
            "id": "3.1",
            "title": "Filter the list",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "All",
                    "desc": "Every campaign that is not archived. Completed campaigns appear only here."
                  },
                  {
                    "label": "In progress",
                    "desc": "Campaigns still being prepared."
                  },
                  {
                    "label": "Live",
                    "desc": "Campaigns that are live or paused."
                  },
                  {
                    "label": "Archived",
                    "desc": "Campaigns that have been archived."
                  }
                ]
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Read a row",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read the name and the objective. “Goal not set yet” means the Plan step still needs a goal."
                  },
                  {
                    "text": "Read the six-part bar: it shows which step the campaign is at."
                  },
                  {
                    "text": "Press the button at the end of the row. It names the next action, such as “Finish the brief”, “Confirm the brief”, “Approve the message”, “Set the goal”, “Draft the channels”, “Decide what is waiting”, “Launch the campaign” or “See the results”."
                  },
                  {
                    "text": "Press the campaign’s name to open it without choosing a step."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Briefs with no campaign yet",
                "body": "Under “All” and “In progress”, the list “Briefs with no campaign yet” shows briefs marked “At the Brief step”. Press a name: its campaign is created or found, and opens at Brief."
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "The Library",
        "description": "The Library holds what you set up once and every campaign reuses. A card shows only when its feature is turned on.",
        "goal": "Know which card leads to which page.",
        "outcome": "You can reach every Library page from the home.",
        "steps": [
          {
            "id": "4.1",
            "title": "Open a Library page",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Brand",
                    "desc": "Voice, visuals and guardrails. Always shown."
                  },
                  {
                    "label": "Personas",
                    "desc": "Who you are talking to. Opens the Personas tab of Campaign Briefs."
                  },
                  {
                    "label": "Playbooks",
                    "desc": "Your repeatable campaign methods."
                  },
                  {
                    "label": "Clients",
                    "desc": "Separate work, data and memory per client. Opens Operations."
                  },
                  {
                    "label": "Import and sync results",
                    "desc": "Ad platform exports and live sync. Opens Campaign Performance."
                  },
                  {
                    "label": "Cross-campaign intelligence",
                    "desc": "Budget moves and the forecast across every campaign."
                  },
                  {
                    "label": "Connections",
                    "desc": "Ad accounts, email and other apps. Always shown."
                  },
                  {
                    "label": "Team directory",
                    "desc": "Everyone’s profile and skills. Always shown."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "A card is missing?",
                "body": "Its feature is turned off for your workspace. Ask a workspace admin to turn it on."
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Where is the list of briefs?",
                "body": "There is no Briefs card. Open “Personas” and press the “Briefs” tab on that page."
              }
            ]
          }
        ]
      },
      {
        "number": 5,
        "title": "The Campaigns page",
        "description": "The Campaigns page is a plain list. Use it to search campaigns, finalize a brief, delete a campaign or design a journey. When Campaign Studio is in your menu, this page has no menu entry of its own; open it at the address /campaigns.",
        "goal": "Make a campaign from a finished brief, and delete one safely.",
        "outcome": "You know what finalizing needs and what deleting does to running ads.",
        "steps": [
          {
            "id": "5.1",
            "title": "Finalize a brief",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Finalize a brief”."
                  },
                  {
                    "text": "Choose the “Organization” if you have more than one, then the “Brief”. Only a brief marked “ready” can be chosen."
                  },
                  {
                    "text": "Press “Finalize”. The campaign is created, or updated if the brief already has one. Its page opens and a message confirms it."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Why a brief cannot be chosen",
                "body": "A brief marked “no core message yet” needs a core message. One marked as out of date needs a fresh core message generated and approved. Each brief has one campaign. If the list of briefs does not load, close the dialog and open it again."
              }
            ]
          },
          {
            "id": "5.2",
            "title": "Find and delete a campaign",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "With more than three campaigns, search or filter by status: “Draft”, “Live”, “Paused”, “Completed” or “Archived”."
                  },
                  {
                    "text": "To delete, press the bin on a row, then “Delete” under “Delete this campaign?”. Ads are paused first, but the ad campaigns stay on the ad platform and you must remove them there. The brief is kept. This cannot be undone."
                  },
                  {
                    "text": "To keep a campaign but take it out of the lists, open it and set “Status” to “Archived” instead."
                  },
                  {
                    "text": "To build an automated journey, press “Design a journey”. The workflow builder opens."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "When ads could not be confirmed paused",
                "body": "The campaign is stopped but not deleted, and the dialog lists the ads that may still be running. Press “Cancel”, pause those ads on the ad platform, then press the bin again. The only other button, “Delete, leave these ads running”, deletes anyway: those ads may keep spending, and this page will no longer list them."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-brand",
    "category": "marketing",
    "title": "Campaign Studio: Brand & Guardrails",
    "description": "Define how a brand sounds and looks, set the rules copy must follow, check a draft against them, and decide when an ad is held for approval.",
    "hero": {
      "title": "Brand & Guardrails",
      "subtitle": "Define the voice once; every campaign is written and checked against it"
    },
    "goal": "Learn to create a brand, write its voice and phrase rules, set per-channel and visual rules, read a compliance score, and control who may edit.",
    "learningObjectives": [
      "Create a brand and describe its voice",
      "Set approved and banned phrases and per-channel rules",
      "Check a draft and read its score",
      "Import rules from a website or a brand guide",
      "Set visual rules, the edit lock and when ads are held"
    ],
    "prerequisites": [
      "An organization for the brand to belong to",
      "Permission to edit that organization",
      "For “Governance” and “Visual rules”: an org admin, or the brand’s creator while its “Edit lock” is “Anyone with write access”"
    ],
    "estimatedMinutes": 15,
    "difficulty": "beginner",
    "surfaces": [
      "/brand"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Create a brand",
        "goal": "Describe the brand so writers and checks can use it.",
        "outcome": "A brand with a voice, key phrases and positioning.",
        "steps": [
          {
            "id": "1.1",
            "title": "Identity and voice",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Brand from the Marketing section of the menu, or press the “Brand” card under “Library” on the Campaign Studio home."
                  },
                  {
                    "text": "Press “New brand”, or “Create a brand” if there are none yet. If the page says “No organization yet”, an organization must be created first."
                  },
                  {
                    "text": "Under “Identity”, choose the “Organization” and enter the “Brand name”. Both are required. Add a “Description”."
                  },
                  {
                    "text": "Under “Voice”, describe the “Voice” in a few words, and set “Formality” from “Very casual” to “Very formal”."
                  },
                  {
                    "text": "In “Writing guidelines”, say how the brand should write. AI writers apply this to tone and wording only."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Parent brands",
                "body": "If you choose a “Parent brand”, this brand adds the parent’s banned phrases to its own, and “Check a draft” applies them. Voice, positioning and visual rules are not inherited. The field shows only when the organization has another active brand."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Phrases and positioning",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Key phrases”, list “Approved phrases” (taglines and claims to reach for first) and “Banned phrases”, one per line."
                  },
                  {
                    "text": "Under “Positioning”, write the “Tagline” and the “Elevator pitch”."
                  },
                  {
                    "text": "Press “Save”. The dialog closes and the brand appears in the list; no other message is shown."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Long text is cut without warning",
                "body": "The name, tagline and a channel tone hold 160 characters. The description, voice, guidelines and pitch hold 4,000. Each phrase list holds 100 entries, and each phrase 400 characters. Anything beyond that is dropped when you save."
              }
            ]
          },
          {
            "id": "1.3",
            "title": "Rules per channel",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Edit the brand and find “Per-channel rules”."
                  },
                  {
                    "text": "Press “Add channel rule”, choose the “Channel”, and set its “Tone” and “Max length”."
                  },
                  {
                    "text": "Add a rule for each channel that should differ from the brand voice. Each channel can have one rule. To remove a rule, press the bin beside it."
                  },
                  {
                    "text": "Press “Save”. Channel rules are part of the editor and are lost if you close it without saving."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Check a draft",
        "goal": "See which rules a piece of copy breaks, and where.",
        "outcome": "You can read a compliance score and fix what lowered it.",
        "steps": [
          {
            "id": "2.1",
            "title": "Run a check",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "If you have several brands, pick one in the “Brand” list at the top of the page first. Pressing a brand under “All brands” opens its editor instead."
                  },
                  {
                    "text": "Press “Check a draft”."
                  },
                  {
                    "text": "Paste the copy into “Text to check”, up to 20,000 characters."
                  },
                  {
                    "text": "Optionally choose a “Channel” to apply that channel’s rules too."
                  },
                  {
                    "text": "Press “Check”. Nothing is saved."
                  }
                ]
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Read the score",
            "content": [
              {
                "type": "prose",
                "text": "The result says “Passes” or “Does not pass” with a score out of 100. A draft passes at 70 or more with no banned phrase. Each match is marked in your text. A draft that is only too long scores 75 and still passes, so read the list as well as the verdict."
              },
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Banned",
                    "desc": "A banned phrase, from this brand or, marked “Banned by a parent brand”, from its parent. The score cannot go above 30."
                  },
                  {
                    "label": "Avoid",
                    "desc": "A phrase to avoid, for the brand or, marked “Avoid on this channel”, for one channel. 8 points each. The editor has no field for these: brand-wide ones arrive through “Import rules” as “Phrase to avoid”."
                  },
                  {
                    "label": "Too casual",
                    "desc": "Casual words in a brand set to “Formal” or “Very formal”, from a short fixed list of English words. 6 points a word, up to 20."
                  },
                  {
                    "label": "Too long",
                    "desc": "Over the channel’s length limit. 25 points."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "What the check does not judge",
                "body": "It looks for banned and avoided phrases, casual words and length. It does not judge tone or whether a claim is accurate."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Import rules",
        "goal": "Start from an existing website or brand guide.",
        "outcome": "Proposed rules reviewed and accepted into the brand.",
        "steps": [
          {
            "id": "3.1",
            "title": "Find and accept rules",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "If you have several brands, pick one in the “Brand” list at the top of the page first. Then press “Import rules”."
                  },
                  {
                    "text": "Set “Read from” to “A website” and enter the “Website address”, or to “A guide file” and choose a file of up to 10 MB."
                  },
                  {
                    "text": "Press “Find rules”. If it says no AI is available to read the source, connect an AI provider and try again."
                  },
                  {
                    "text": "Under “Waiting for review”, press “Accept” or “Reject” on each proposed rule."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Accepting saves at once",
                "body": "An accepted rule is written to the brand immediately. An accepted voice, formality, tagline, elevator pitch or competitive frame replaces the current value; phrases and guidelines are added to what is there. Read each one before accepting. The button that accepts all of them shows when more than one rule is waiting, and stops at the first rule that fails to save."
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Looks, locks and holds",
        "goal": "Control how ads must look, who may edit the brand and when an ad waits.",
        "outcome": "The brand is protected and ads are held on your terms.",
        "steps": [
          {
            "id": "4.1",
            "title": "Visual rules",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "If you have several brands, pick one in the “Brand” list at the top of the page first. On the “Looks” card, press “Visual rules”."
                  },
                  {
                    "text": "Set whether “Every ad must show the logo” and the “Smallest logo width (pixels)”."
                  },
                  {
                    "text": "List the allowed text colours, background colours and fonts, and any required disclaimer."
                  },
                  {
                    "text": "To keep part of an ad clear for the logo, press “Add a logo area” and enter the four percentages. A brand can have up to 8."
                  },
                  {
                    "text": "Press “Save”. It stays greyed out while a field is invalid."
                  }
                ]
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Who may edit",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Edit the brand and find “Governance”."
                  },
                  {
                    "text": "Set the “Edit lock”: “Anyone with write access”, “Creator + listed editors + org admins” or “Org admins only”."
                  },
                  {
                    "text": "With the middle option, tick the people under “Allowed editors”."
                  },
                  {
                    "text": "Press “Save”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "A lock is enforced on save",
                "body": "Someone who may not edit a locked brand can still open the editor; they are refused when they press save. The dialog says so at the top."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "You can lock yourself out",
                "body": "If you are not an org admin, you cannot undo a lock yourself, and “Org admins only” shuts you out of the brand entirely."
              }
            ]
          },
          {
            "id": "4.3",
            "title": "When ads are held",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Governance”, set “Hold ads for approval”: “Never on brand compliance”, “When the ad uses a banned phrase” or “When the compliance score is below a number”."
                  },
                  {
                    "text": "For the last option, set “Lowest score that may go out (0 to 100)”. Left blank, it is 60."
                  },
                  {
                    "text": "Press “Save”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "This rule covers ads only",
                "body": "It applies to ads whose brief uses this brand. Pages, emails and social posts are not checked against it. The hold number is separate from the pass mark of 70 used by “Check a draft”."
              }
            ]
          },
          {
            "id": "4.4",
            "title": "History, conflicts and deleting",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Edit brand”, then press “Change history” near the bottom of the editor to open it. It shows who changed which rule."
                  },
                  {
                    "text": "To use your own typeface in exported ads, open “Ad fonts” in the editor, tick the box confirming you have the right to embed the font, and choose a TTF or OTF file of up to 2 MB. It uploads at once, without “Save”."
                  },
                  {
                    "text": "If saving says the brand changed since you opened it, close the editor, reload and make your edits again."
                  },
                  {
                    "text": "To delete, press the bin beside the brand in “All brands” and confirm “Delete this brand?”. With more than three brands, a search box and a status filter help you find one."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Deleting cannot be undone",
                "body": "Campaign assets that were written against the brand lose their brand reference."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-briefs",
    "category": "marketing",
    "title": "Campaign Studio: Campaign Briefs",
    "description": "Write a campaign brief section by section, check it, give it a core message and confirm it, so a campaign can be made from it.",
    "hero": {
      "title": "Campaign Briefs",
      "subtitle": "Every field on the brief page, and what makes a brief ready"
    },
    "goal": "Learn to take a brief from a blank draft to Confirmed: fill each section, save and validate, approve a core message, and know where the brief becomes a campaign.",
    "learningObjectives": [
      "Create a brief, by hand or from a web page or document",
      "Fill in Product, Audience, Channels, Messaging, Offer and Plan",
      "Tell a draft from a saved brief, and fix what validation reports",
      "Get a core message and confirm the brief",
      "Rename, duplicate and delete briefs safely"
    ],
    "prerequisites": [
      "The feature “Personas & Campaign Brief” turned on by a workspace admin (it is off by default)",
      "An organization (a client) to put the brief in; a workspace owner creates organizations",
      "An AI provider connected, to generate the core message",
      "Permission to edit that organization; without it the page shows an error when you save"
    ],
    "estimatedMinutes": 20,
    "difficulty": "beginner",
    "surfaces": [
      "/campaign-brief",
      "/campaign-brief?tab=briefs",
      "/campaign-studio/campaigns/*/brief"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Create a brief",
        "goal": "Start a brief and, if you have one, let a source fill in the first draft.",
        "outcome": "A brief exists with the status Draft.",
        "steps": [
          {
            "id": "1.1",
            "title": "Start a new brief",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu. Under “Library”, press “Personas”, then press the “Briefs” tab."
                  },
                  {
                    "text": "If your menu shows Campaign Briefs instead of Campaign Studio, open that. You land on the “Briefs” tab."
                  },
                  {
                    "text": "Press “New brief”. With more than three briefs, a search box and a status filter above the list help you find an existing one."
                  },
                  {
                    "text": "Choose the “Organization” and type a “Campaign name”. Both are required. “Product” can wait."
                  },
                  {
                    "text": "If the dialog offers “Start with this client's usual setup”, leave the brand and persona ticked to reuse them, or untick what this campaign should not use."
                  },
                  {
                    "text": "Press “Create”. The brief opens with the status “Draft” and every channel switched off."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "No organization yet?",
                "body": "Briefs and personas belong to an organization. If the page says “No organization yet”, ask a workspace owner to create one, then come back."
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "The quicker route",
                "body": "On the Campaign Studio home, “New campaign” creates a brief and its campaign together and opens this same editor on the campaign’s Brief step."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Start from a web page or a document",
            "content": [
              {
                "type": "prose",
                "text": "A source saves typing. The app reads it and proposes personas, a product summary and competitors. Nothing is applied until you tick it."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Start from a source”, set “Source” to “Web page” or “Document”."
                  },
                  {
                    "text": "Enter the “Web address” (it must start with https:// or http://), or choose a file of up to 32 MB."
                  },
                  {
                    "text": "Press “Read and propose”. “Last read” shows “Reading” and then “Done”."
                  },
                  {
                    "text": "Tick the proposals you want under “Personas”, “Product summary” and “Competitors”. All start unticked."
                  },
                  {
                    "text": "Press the Apply button. The editor reopens with the new content."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Two things to know before applying",
                "body": "A ticked product summary replaces the product description you already have. And proposals cannot be applied over unsaved edits: save or discard your changes to the brief first. Applying counts as a content change, so a confirmed brief returns to “Draft”. If the read fails, check the address or the file and press “Read and propose” again."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Fill in the sections",
        "description": "The brief is one long page. The section list beside the form and the Back and Next buttons only move you around; no section is locked.",
        "goal": "Give the brief everything generation will use.",
        "outcome": "Product, audience, channels, messaging and plan are filled in.",
        "steps": [
          {
            "id": "2.1",
            "title": "Product",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Fill in “Objective”, “Product”, “Product description” and “Industry / vertical”."
                  },
                  {
                    "text": "Leave “Buying stage for this campaign” on its first option to use each persona’s own stage, or pick one stage for the whole campaign."
                  },
                  {
                    "text": "Choose a “Brand” so copy follows its voice and rules, or leave “No brand”. “Edit in Library” opens the brand page."
                  },
                  {
                    "text": "Choose a “Knowledge collection” if copy should be grounded in your documents. Research needs one. Workspace admins add documents with “Manage source documents”."
                  },
                  {
                    "text": "Set “Knowledge grounding”: “Best effort (ground when possible)”, “Strict (fail instead of guessing)” or “Off (no knowledge retrieval)”."
                  },
                  {
                    "text": "List rivals in “Competitors (comma-separated)”. The first 10 are kept, and each is cut to 80 characters."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Strict needs a collection",
                "body": "With strict grounding and no knowledge collection, validation fails: no claim can be checked against a source."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Audience and channels",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Audience”, tick the personas this campaign speaks to. At least one is required."
                  },
                  {
                    "text": "No suitable persona? Press “Add a persona”, give it a “Persona name” and a “Role / title”, and press “Add persona”. It is added and ticked for this brief. Press “Save” to keep it on the brief."
                  },
                  {
                    "text": "Under “Channels”, tick what the campaign should produce: “Landing page”, “Ad variants”, “Email sequence”, “Creative briefs”, “Social posts” or “Text messages (SMS)”. At least one is required."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "A quick persona is only a start",
                "body": "A persona added here has a name and a role. Add its pain points, objections and wording on the “Personas” tab; see the tutorial on personas and research."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Messaging and the offer",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Messaging”, write the “Primary value proposition” (required), the “Proof points” (one per line), the “CTA strategy” and, if the brand voice should bend for this campaign, a “Tone override”."
                  },
                  {
                    "text": "Under “Offer”, fill in only the terms that are real: “Promise”, “Price”, “Price currency”, “Price note”, “Guarantee”, “Deadline”, “Why act now” and “Risk reversal”."
                  },
                  {
                    "text": "Press “Add a bonus” for each bonus, up to 10. A bonus value needs a price first, because it uses the price currency."
                  },
                  {
                    "text": "Check three pairs before saving: a price needs a currency, a price note without a price is dropped, and a bonus value without a bonus name is dropped."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Copy states only what the offer says",
                "body": "With an offer set, generated copy states only its terms. With no offer, copy names no price, bonus or guarantee. Enter money as you would write it, such as 499.00; use whole numbers for currencies without cents."
              }
            ]
          },
          {
            "id": "2.4",
            "title": "Plan and tracking",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Plan & tracking”, enter the “Total budget” and its “Currency (ISO code)”, a three-letter code such as USD or EUR."
                  },
                  {
                    "text": "Fill in “UTM source”, “UTM medium” and “UTM campaign” so visits can be traced back to this campaign. “UTM term” and “UTM content” are optional. Each value can be up to 120 characters; a longer one stops the save. An empty “UTM campaign” is filled in with the brief’s id when you publish."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Budget per channel is read-only here",
                "body": "If the brief carries a per-channel plan, this section shows it. It cannot be edited on this page."
              }
            ]
          },
          {
            "id": "2.5",
            "title": "Read the review",
            "content": [
              {
                "type": "prose",
                "text": "The last stop in the section list, “Check and confirm”, opens the section “Review — what generation will use”. It the brief as a row of chips. Read it before you generate anything."
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Brand: “Brand bound”, or “No brand — voice/guardrails off”"
                  },
                  {
                    "label": "Personas: a count, or “No personas”"
                  },
                  {
                    "label": "Knowledge: “Knowledge base bound”, or “No knowledge base — ungrounded”"
                  },
                  {
                    "label": "Offer: “Offer set: copy states only its terms”, or “No offer: copy names no price, bonus or guarantee”"
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "The knowledge chip shows the saved brief",
                "body": "It does not reflect a collection you picked but have not saved yet. Save, then read it again."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Save and validate",
        "goal": "Apply your edits to the brief and clear every issue.",
        "outcome": "Validation says the brief is ready to generate.",
        "steps": [
          {
            "id": "3.1",
            "title": "Drafts and saving",
            "content": [
              {
                "type": "prose",
                "text": "Your edits are kept as a draft a moment after you stop typing. The draft is stored with the brief: there is only one, and anyone who can open the brief sees it. The brief itself changes only when you press “Save”."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Watch the line at the bottom of the editor. It reads “Unsaved changes”, then “Saving draft…”, then says when the draft was saved and reminds you to save."
                  },
                  {
                    "text": "A saved draft is not a saved brief. If the line says the draft could not be saved, press “Save” or edit again."
                  },
                  {
                    "text": "Press “Save” at the top. The page confirms with “Brief saved.” and the line reads “No unsaved changes”."
                  },
                  {
                    "text": "If you come back to a brief with a draft, a notice offers “Discard draft”. If the brief changed after your draft was kept, the draft is held back and you can press “Load my draft”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Saving a content change resets the status",
                "body": "Changing the content of a validated or confirmed brief returns it to “Draft”, raises its revision and marks its core message as out of date. Changes to UTM values alone do not."
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Validate",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Validate”. With unsaved edits the button reads “Save & validate” and saves first."
                  },
                  {
                    "text": "If issues are listed, follow each link to its section, fix it, and validate again."
                  },
                  {
                    "text": "Read anything under “Worth checking before you generate:”. These are warnings, not blockers."
                  }
                ]
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "A campaign name"
                  },
                  {
                    "label": "A product"
                  },
                  {
                    "label": "At least one persona"
                  },
                  {
                    "label": "A primary value proposition"
                  },
                  {
                    "label": "At least one channel"
                  },
                  {
                    "label": "A knowledge collection, if grounding is strict"
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Validating does not change the status chip",
                "body": "The chip stays “Draft” after a clean validation. It becomes “Validated” when a core message is saved or approved on a brief that passes these checks."
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Core message and confirmation",
        "description": "The core message is the one argument every channel repeats: a headline, a supporting statement, proof points, a call to action and a tone.",
        "goal": "Give the brief a core message and confirm it.",
        "outcome": "The brief shows the status Confirmed.",
        "steps": [
          {
            "id": "4.1",
            "title": "Generate the core message",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Above the Product section, find the notice “No core message yet.” and press “Generate with the Brief Strategist”. With unsaved edits it reads “Save and generate with the Brief Strategist”."
                  },
                  {
                    "text": "The main chat opens with a prepared message. Send it and let the Brief Strategist work."
                  },
                  {
                    "text": "Approve or reject the result on the card that appears in the chat."
                  },
                  {
                    "text": "If you return to the brief first, a notice says a new core message is waiting for your approval. Workspace admins can press “Review it” there; everyone else approves in the chat."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Nothing is saved until you approve",
                "body": "A generated core message is saved to the brief only when you approve it. Once a current core message exists, the generate button is gone: change it with “Edit”, or change the brief and generate again."
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Rather talk it through?",
                "body": "Save first, then press “Draft with the Strategist” in the panel beside the form and choose “Write the core message for this brief”. Unlike the main button, this panel does not save your edits for you."
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Or write it yourself",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Write it yourself”, or “Edit” if a core message already exists."
                  },
                  {
                    "text": "Fill in “Headline”, “Supporting statement”, “Core message proof points”, “CTA” and “Tone”. All five are required."
                  },
                  {
                    "text": "Optionally add a “Secondary CTA” and up to 6 objections with “Add an objection”. An objection with only one half filled in is dropped when you save."
                  },
                  {
                    "text": "Press “Save core message”. The page confirms with “Core message saved”."
                  },
                  {
                    "text": "If the brief was already Confirmed, saving a new core message returns it to “Validated”. Confirm it again."
                  }
                ]
              }
            ]
          },
          {
            "id": "4.3",
            "title": "Confirm the brief",
            "content": [
              {
                "type": "prose",
                "text": "The card “Confirm this brief” appears only when the brief is Validated, its core message is current, no core message is waiting for review, and you have no unsaved edits."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Confirm brief”. The page confirms with “Brief confirmed.” and the chip reads “Confirmed”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "No confirm card?",
                "body": "Fix every issue “Validate” reports and save. Then give the brief a fresh core message: generate it again, or press “Edit” and “Save core message”. A core message saved while the brief was incomplete does not count. The brief becomes “Validated” and the card appears."
              }
            ]
          },
          {
            "id": "4.4",
            "title": "Turn the brief into a campaign",
            "content": [
              {
                "type": "prose",
                "text": "This page does not create the campaign. Campaign Studio or the Campaigns page does. Both need the feature “Campaign Studio — orchestration” turned on."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio. Under “Briefs with no campaign yet”, press the brief’s name. Its draft campaign is created and opens at the Brief step."
                  },
                  {
                    "text": "If Campaigns is in your menu, you can instead open it and press “Finalize a brief”. That needs a brief whose core message is current."
                  },
                  {
                    "text": "Back on the brief, a chip in the header now names the campaign. Press it to open the campaign."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 5,
        "title": "Manage your briefs",
        "goal": "Keep the list tidy without losing work.",
        "outcome": "You can reuse a brief and know what deleting one costs.",
        "steps": [
          {
            "id": "5.1",
            "title": "Rename, duplicate and delete",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Rename: press the pencil beside the name (“Rename brief”), type the new name and save. A rename counts as a content change: a confirmed brief returns to “Draft” and its core message must be generated or saved again."
                  },
                  {
                    "text": "Reuse: press “Save”, then “Duplicate”. You return to the list with a draft copy of the saved brief, with the word copy added to its name. The copy has no core message and no research."
                  },
                  {
                    "text": "Delete: press the bin on the brief’s row in the list and confirm “Delete this brief?”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Deleting a brief that has a campaign",
                "body": "The campaign stays, but it loses its brief and can never be finalized again from it. Deleting also removes the brief’s core message and its research: quotes, ad angles and targeting packs. Hooks already in the hook bank stay. A duplicate keeps only the brief’s fields, so duplicate first only if those are what you need."
              }
            ]
          },
          {
            "id": "5.2",
            "title": "When something goes wrong",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Save is greyed out",
                    "desc": "A budget, currency or offer value is invalid. Fix the field marked in red; drafts also pause until it is fixed."
                  },
                  {
                    "label": "The brand is not available",
                    "desc": "The brand was removed or belongs to another client. Choose a listed brand or “No brand”, or reload to check again."
                  },
                  {
                    "label": "The saved collection is unavailable",
                    "desc": "Choose another collection, or press “Clear knowledge collection”."
                  },
                  {
                    "label": "Collections did not load",
                    "desc": "Press “Retry knowledge collections”. Your saved choice is unchanged."
                  },
                  {
                    "label": "The core message would not save",
                    "desc": "The brief changed while you were editing. Your text is kept: copy what you need, cancel, and edit again."
                  },
                  {
                    "label": "A list did not load",
                    "desc": "A failed load is not an empty list. Reload the page."
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-personas-and-research",
    "category": "marketing",
    "title": "Campaign Studio: Personas and Research",
    "description": "Describe who a campaign speaks to, then use a brief’s Intel view: customer quotes, ad angles, the copy bank, the hook bank and targeting packs.",
    "hero": {
      "title": "Personas and Research",
      "subtitle": "Who you are talking to, and the evidence behind what you say"
    },
    "goal": "Learn to write personas that copy can use, and to read and manage the research a brief collects.",
    "learningObjectives": [
      "Create and edit a persona",
      "Read a persona card",
      "Run research and read customer evidence and ad angles",
      "Write lines into the copy bank",
      "Mark hooks tested or retire them"
    ],
    "prerequisites": [
      "The feature “Personas & Campaign Brief” turned on by a workspace admin",
      "An organization, and permission to edit it",
      "For research and the copy bank: a brief with an approved, current core message (see “Campaign Studio: Campaign Briefs”)",
      "For research: a saved “Knowledge collection” on the brief that holds your source documents"
    ],
    "estimatedMinutes": 12,
    "difficulty": "intermediate",
    "surfaces": [
      "/campaign-brief",
      "/campaign-brief?tab=personas"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Personas",
        "description": "A persona here is a description of a buyer for writing copy. It is not a contact in your CRM.",
        "goal": "Write a persona with enough detail to shape copy.",
        "outcome": "A persona card that shows what the buyer worries about and how they talk.",
        "steps": [
          {
            "id": "1.1",
            "title": "Create a persona",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu and press “Personas” under “Library”. If your menu shows Campaign Briefs instead, open it and choose the “Personas” tab."
                  },
                  {
                    "text": "Press “New persona”."
                  },
                  {
                    "text": "Choose the “Organization” and enter a “Persona name” (required) and a “Role / title”."
                  },
                  {
                    "text": "Set the “Buyer stage”: “Unaware”, “Problem-aware”, “Solution-aware” or “Product-aware”. It starts on “Problem-aware”."
                  },
                  {
                    "text": "Fill in “Pain points”, “Objections”, “Goals”, “Proof they need” and “Words they use”, one item per line."
                  },
                  {
                    "text": "Add “Audience notes” and a “Brand” if the persona belongs to one, then press “Save”. The dialog closes and the new card appears; no message confirms it."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Put the most important item first",
                "body": "The card shows only the first line of each list, so lead with the pain point and the objection that matter most."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Read, edit and delete",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read a card: “Worries about”, “Pushes back with”, “Needs to see” and “Says it like”. A row shows only if you filled in that list."
                  },
                  {
                    "text": "Press “Edit”, or the persona’s name, to change it. The dialog is titled “Edit persona”."
                  },
                  {
                    "text": "To remove one, use its delete button and confirm “Delete this persona?”. Briefs that use the persona lose it."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Search appears when the list grows",
                "body": "Search and the filter show once there are more than three personas. If nothing matches, press “Clear filters”. Otherwise empty the search box and choose “All stages”."
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Personas from a source",
                "body": "On a brief, “Start from a source” reads a web page or a document and proposes personas for you to accept."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Research in the Intel view",
        "description": "Open a brief and switch from “Editor” to “Intel”. Evidence, angles and targeting packs are produced by research with the Brief Strategist; they cannot be typed in on this page.",
        "goal": "Read what research found and keep only what is useful.",
        "outcome": "You know where each kind of research lives and how it connects.",
        "steps": [
          {
            "id": "2.1",
            "title": "Run research",
            "content": [
              {
                "type": "callout",
                "variant": "warning",
                "title": "What research needs",
                "body": "Research needs an approved, current core message and a saved knowledge collection that holds your source documents. Without both it cannot run."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open a brief and choose “Intel”."
                  },
                  {
                    "text": "If “Voice-of-customer evidence” says “No evidence yet”, press “Run research with the Strategist”. Unsaved edits to the brief are saved first."
                  },
                  {
                    "text": "The main chat opens with the Brief Strategist. Send the prepared message and answer its question about which ad platform to target."
                  },
                  {
                    "text": "Come back to the brief and open “Intel”. Results are saved as they are found."
                  },
                  {
                    "text": "To run research again once quotes exist, switch to “Editor”, press “Draft with the Strategist” and choose “Research the market for this brief”."
                  }
                ]
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Customer evidence",
            "content": [
              {
                "type": "prose",
                "text": "Evidence is what customers actually said, sorted by what it expresses."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Filter the quotes by “Pain”, “Desire”, “Objection” or “Praise”."
                  },
                  {
                    "text": "To remove a quote, delete it and confirm “Delete this quote?”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "A cited quote cannot be deleted",
                "body": "If angles or targeting packs cite the quote, delete those first, then remove the quote."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Ad angles and the matrix",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read “Ad angles”: each is one argument the campaign can make. You can delete an angle (“Delete this angle?”) but not edit it here."
                  },
                  {
                    "text": "Read “Angles by hook format”, shown once there is data. Each cell says how far that angle has been taken in that format."
                  }
                ]
              },
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "No hook",
                    "desc": "There is no usable hook for this angle in this format: none was written, or the only ones were retired or rejected. This is a gap you can fill."
                  },
                  {
                    "label": "In the hook bank only",
                    "desc": "The hook bank has a hook for this angle in this format, but the angle’s own list does not."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Copy bank, hook bank and targeting",
        "goal": "Produce ready-to-use lines and record which ones worked.",
        "outcome": "A bank of lines for this brief, and hooks with an honest status.",
        "steps": [
          {
            "id": "3.1",
            "title": "Write lines into the copy bank",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Copy bank”, if lines already exist, press “Write more” to open the form."
                  },
                  {
                    "text": "Set how many “Headlines”, “Subheads” and “Calls to action” you want, from 0 to 50 each. Ask for at least one line."
                  },
                  {
                    "text": "Press “Write lines”. Lines appear as they are written. New lines also land in the hook bank as candidates."
                  },
                  {
                    "text": "When it is done, “Last run” reads “Finished” and lists any lines it could not write."
                  },
                  {
                    "text": "Use the buttons above the lines to show only headlines, subheads or calls to action. A rejected line shows its reason."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "The copy bank needs a current core message",
                "body": "Every line argues the core message. If the brief has none, approve one first. If the brief changed after its core message was approved, regenerate and approve the core message first."
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Keep the hook bank honest",
            "content": [
              {
                "type": "prose",
                "text": "The “Hook bank (organization-wide)” is shared by every brief in the organization. A hook has a status: “Candidate”, “Tested”, “Rejected” or “Retired”."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "When a candidate hook has run, press “Mark tested”. In the dialog, optionally add a “Performance reference (optional)” of up to 200 characters, such as where the result is recorded, and press “Mark tested” again."
                  },
                  {
                    "text": "When a hook should no longer be used, press “Retire”. It takes effect at once, with no confirmation, and cannot be undone."
                  },
                  {
                    "text": "Use “All statuses” above the bank to show hooks of one status."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Only tested hooks are used",
                "body": "When channels are generated, only hooks marked tested are fed in. A candidate is not used until you mark it tested."
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "No Reject button here",
                "body": "This page can mark a hook tested or retire it. It has no control that sets “Rejected”."
              }
            ]
          },
          {
            "id": "3.3",
            "title": "Targeting packs",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read “Targeting packs”: each covers one ad platform (Meta, Google, LinkedIn or TikTok) and lists audiences, interests and keywords, with the reason for them."
                  },
                  {
                    "text": "Remove one you will not use by deleting it and confirming “Delete this targeting pack?”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "When to reload",
                "body": "Copy bank progress refreshes on its own for about ten minutes. Quotes, angles and targeting packs do not refresh: reload the page to see new research."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-campaign-plan",
    "category": "marketing",
    "title": "Campaign Studio: The Campaign Page and the Plan Step",
    "description": "Find your way around one campaign, then set its goal, dates, owner, products and linked plans on the Plan step.",
    "hero": {
      "title": "The Campaign Page and the Plan Step",
      "subtitle": "How a campaign page is laid out, and everything the Plan step holds"
    },
    "goal": "Learn the frame every campaign step shares (the steps row, the status, the overview) and each card on the Plan step.",
    "learningObjectives": [
      "Move between a campaign’s steps and its overview",
      "Change a campaign’s status and know what pausing does",
      "Set the goal, dates and owner",
      "Choose the ad account approved ads go to",
      "Link products and plans"
    ],
    "prerequisites": [
      "The feature “Campaign Studio — orchestration” turned on by a workspace admin",
      "A campaign (see “Campaign Studio: Home and the Campaign List”)",
      "Permission to edit the client; without it you can read, and saving is refused"
    ],
    "estimatedMinutes": 12,
    "difficulty": "beginner",
    "surfaces": [
      "/campaign-studio/campaigns/*/plan"
    ],
    "phases": [
      {
        "number": 1,
        "title": "The campaign page",
        "goal": "Know what is on every step of a campaign.",
        "outcome": "You can reach any step and read where the campaign stands.",
        "steps": [
          {
            "id": "1.1",
            "title": "Steps, next action and overview",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open a campaign from the Campaign Studio home. The numbered row under the page title shows Brief, Plan, Create, Review, Launch and Measure. Press “Plan”, or any other step, to open it."
                  },
                  {
                    "text": "Read “Next:” in the bar at the bottom. It names the one action that moves the campaign forward."
                  },
                  {
                    "text": "On any step, press “Overview” in the bar at the bottom to see the whole campaign: “Everything in this campaign”, “Decided so far” and “Still ahead”."
                  },
                  {
                    "text": "If the Overview shows a warning you have dealt with, press “Mark as reviewed” to dismiss it."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "The Brief step is the brief editor",
                "body": "The Brief step shows what the brief still needs, what is optional, and the same editor as the Campaign Briefs page. See “Campaign Studio: Campaign Briefs” for every field."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Status",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In the header, “Status” is “Draft”, “Live”, “Paused”, “Completed” or “Archived”. Choosing another saves at once."
                  },
                  {
                    "text": "Choosing “Live” by hand launches nothing: use the Launch step. “Completed” leaves ads running, so set “Paused” first and check that the ads stopped."
                  },
                  {
                    "text": "Pausing or archiving a campaign pauses its ads. If a pause could not be confirmed, the page warns that ads may still be running; press “Pause its ads now”."
                  },
                  {
                    "text": "To restart a paused campaign, set “Status” back to “Live”. Held emails can send again, but ads stay paused: turn them on from the Launch step or on the ad platform, and start any stopped run again."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Prefer to describe it?",
                "body": "“Run with the Strategist” opens the chat with a prepared message about this campaign. Nothing is sent until you send it."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Goal, dates and owner",
        "goal": "Say what the campaign is for, when it runs and who looks after it.",
        "outcome": "The campaign has a goal that results are measured against.",
        "steps": [
          {
            "id": "2.1",
            "title": "Set the goal",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On the Plan step, in “Campaign goal”, choose the “Metric”. ROAS is the return on ad spend, CPA the cost per order and CPL the cost per lead."
                  },
                  {
                    "text": "Enter a “Target” above zero, and a date in “By (optional)” if there is a deadline."
                  },
                  {
                    "text": "Press “Set goal”. The card then shows the goal. Later the button reads “Update goal”, and “Clear goal” removes it."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "The step may stay open after the goal",
                "body": "The Plan step is finished when the campaign has a goal and a production plan. The production plan is written at the end of a full run, started with the Strategist or with Autopilot on the Overview; no button on this step creates it. Until then “Next:” may read “Make the plan” and lead back here. You can still draft channels on the Create step."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Dates",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Campaign dates”, set “Start date (optional)” and “End date (optional)”."
                  },
                  {
                    "text": "Press “Save dates”. The card then shows the dates. An end date before the start date is refused. “Clear dates” removes them."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Dates are for planning only",
                "body": "Nothing starts or stops on these dates. To launch at a set time, use “Launch later” on the Launch step."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Where approved ads go",
            "content": [
              {
                "type": "prose",
                "text": "This card appears when the campaign has the ad variants channel. Choose an ad account before you approve the ad copy: the choice is read at the moment the draft is approved."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Ask a workspace admin to connect the client’s ad account first, if it is not connected."
                  },
                  {
                    "text": "In “Where approved ads go”, choose the “Ad platform” and enter the “Ad account ID”."
                  },
                  {
                    "text": "Fill in what the platform needs: “Facebook Page ID” for Meta, “TikTok identity ID” for TikTok, or an answer to “EU political advertising” for Google. LinkedIn needs nothing more."
                  },
                  {
                    "text": "Enter the “Landing page” (it must start with https), the “Starting daily budget” and the “Currency” of the ad account."
                  },
                  {
                    "text": "Press “Save ad account”. The card then names the account and the daily budget. “Clear” removes the choice."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "One paused campaign, one ad",
                "body": "Approving the ad copy creates one paused campaign with the first approved ad for that platform. Nothing spends until someone turns it on. With no account chosen, approved ads become a draft document instead."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Use the account’s own currency",
                "body": "Amounts are not converted, and the currency you enter is not checked against the account. Check the budget on the ad platform before you turn the ads on."
              }
            ]
          },
          {
            "id": "2.4",
            "title": "Owner",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Campaign owner”, choose the “Owner” and press “Save owner”. The card then names the owner."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "A label, not a permission",
                "body": "The owner is shown on the campaign. It grants no access and sends no notification."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Products and plans",
        "goal": "Connect the campaign to what it sells and how it is laid out.",
        "outcome": "The campaign names its products and shows its linked plans.",
        "steps": [
          {
            "id": "3.1",
            "title": "Link products",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Products”, press “Choose products” and search the client’s catalog."
                  },
                  {
                    "text": "Give each product a role: “Primary”, “Secondary” or “Not linked”. Only one product can be primary."
                  },
                  {
                    "text": "Press “Save products”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Needs the store",
                "body": "Products come from the store catalog. With the feature “E-Commerce” off, the card says products cannot be linked."
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Link a plan",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Plans”, press “Link a plan”, choose the “Plan” and press “Link plan”."
                  },
                  {
                    "text": "Press “Open plan” on a row to edit it."
                  },
                  {
                    "text": "Press “Unlink” and confirm to detach it. The plan and the campaign both stay."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Linking moves a plan",
                "body": "A plan belongs to one campaign. Linking one that is in another campaign moves it here. To make a plan, see “Campaign Studio: The Campaign Plan Editor”."
              }
            ]
          },
          {
            "id": "3.3",
            "title": "Budget plan",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "If Campaign Intelligence is on, “Budget plan” shows the plan saved for this campaign. Press “Plan a budget in Campaign Intelligence” to make or change one."
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.2.0"
  },
  {
    "id": "campaign-studio-campaign-create",
    "category": "marketing",
    "title": "Campaign Studio: The Create Step",
    "description": "Draft each channel of a campaign, check the drafts, reject single items, run a channel again, and download approved ads for upload.",
    "hero": {
      "title": "The Create Step",
      "subtitle": "From a confirmed brief to drafts for every channel"
    },
    "goal": "Learn to start channel drafts, read their states, send back what is wrong, and follow the runs that produce them.",
    "learningObjectives": [
      "Generate a channel draft and watch its run",
      "Read the automatic checks on a draft",
      "Reject single items and ask for more like a good one",
      "Run a rejected channel again with a different direction",
      "Download approved ads and follow runs in Command"
    ],
    "prerequisites": [
      "A campaign with a confirmed brief",
      "The feature “Campaign Channels” turned on by a workspace admin, plus Email for emails and texts, Documents for social posts and Creative Briefs for creative briefs",
      "A role that can edit the client and start runs",
      "An AI key for the workspace: drafting uses it"
    ],
    "estimatedMinutes": 15,
    "difficulty": "intermediate",
    "surfaces": [
      "/campaign-studio/campaigns/*/create"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Draft the channels",
        "goal": "Start a draft for each channel the brief switched on.",
        "outcome": "Every channel has a draft waiting in Review.",
        "steps": [
          {
            "id": "1.1",
            "title": "Read the board",
            "content": [
              {
                "type": "prose",
                "text": "To get here, open a campaign and press “Create” in the numbered row under its title. “Channel drafts” has one card for each channel switched on in the brief: “Landing page”, “Ad variants”, “Email sequence”, “Creative briefs”, “Social posts” or “Text messages (SMS)”."
              },
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Not started",
                    "desc": "No draft yet. Generate one."
                  },
                  {
                    "label": "Drafting",
                    "desc": "A run is writing it."
                  },
                  {
                    "label": "Awaiting review",
                    "desc": "The draft is ready and waiting for a decision on the Review step."
                  },
                  {
                    "label": "Approved",
                    "desc": "A person approved it."
                  },
                  {
                    "label": "Rejected",
                    "desc": "A person sent it back. Run the channel again."
                  },
                  {
                    "label": "Stopped before approval",
                    "desc": "The run failed or was cancelled. Run the channel again."
                  },
                  {
                    "label": "Out of date",
                    "desc": "The core message changed after this draft was made. Run the channel again before launch. For an approved draft, the button appears once the brief has an approved core message, while the campaign is still a draft."
                  }
                ]
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Generate a channel",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On a channel that has not started, press “Generate”."
                  },
                  {
                    "text": "Optionally narrow it with “Write for”, “Buyer stage”, “Pain point” and “Tone”."
                  },
                  {
                    "text": "Press “Start the run”."
                  },
                  {
                    "text": "Press “Watch the run” to follow it. The finished draft goes to Review on its own."
                  },
                  {
                    "text": "Unsure what to make? Press “Ask the Creative Director” to talk it through in chat."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "If the run does not start",
                "body": "You need a role that can edit this client and start runs; ask an admin. A campaign that is completed or archived cannot be drafted. If someone else is already running the channel, no second run is started."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Check and correct a draft",
        "goal": "Fix what is wrong without throwing the whole draft away.",
        "outcome": "Only the items you are happy with go forward.",
        "steps": [
          {
            "id": "2.1",
            "title": "Read the checks",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On a channel card, press the button that starts with Checks for and names the channel. The panel covers “Claims”, “Duplicates”, “Reading level”, “Length” and “Brand”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Checks advise; they do not block",
                "body": "A failed check does not stop anyone approving the draft. Read them before you decide."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Reject single items",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "At the bottom of the checks panel, under “Review each item”, tick the items that should not go out."
                  },
                  {
                    "text": "Choose a “Reason” (required) and add a “Note (optional)”."
                  },
                  {
                    "text": "Press the Reject button, which says how many items you ticked. The page confirms with “Saved.”."
                  },
                  {
                    "text": "Changed your mind? Press “Reconsider” on a rejected item."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "What rejecting an item does",
                "body": "Rejected items are left out when the draft is approved. This is where you give a reason; the approval card on the Review step has no note field. Do not reject every item: approval then fails and nothing is created. Reject the whole draft on the Review step instead."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "More like this",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On a channel marked “Rejected” or “Stopped before approval”, open its checks panel."
                  },
                  {
                    "text": "On an item you like, press “More like this”. A new run replaces that draft. The button is not shown on drafts that are approved or waiting for review."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "It starts a run straight away",
                "body": "There is no confirmation, and the run uses your AI key."
              }
            ]
          },
          {
            "id": "2.4",
            "title": "Run a channel again",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On a channel that was rejected or stopped, or approved but out of date, press the button that says Run, the channel’s name, and again."
                  },
                  {
                    "text": "Optionally answer “How should the new draft differ?”."
                  },
                  {
                    "text": "Press “Start the run”."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Use the results",
        "goal": "Take approved ads out, add search articles and follow the runs.",
        "outcome": "You have upload files for your ads and know where every run stands.",
        "steps": [
          {
            "id": "3.1",
            "title": "Download ads for upload",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On “Ad variants”, once approved, press “Download for upload”."
                  },
                  {
                    "text": "Enter the “Landing page” address (it must start with https), and optionally a “Daily budget (optional)”."
                  },
                  {
                    "text": "Choose the format: “Google Ads Editor file”, “Meta Ads Manager file”, “TikTok sheet to paste” or “LinkedIn sheet to paste”."
                  },
                  {
                    "text": "To include pictures, press “Add images” and use the .zip download."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "When to use the file",
                "body": "With an ad account chosen on the Plan step, approving the ad variants creates one paused campaign on the platform, with the first approved ad. Use the file when no account is chosen, or to take the other approved ads there."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Check the file after importing it",
                "body": "These files have not been checked against a real import on each platform. Look over the ads in the platform before you turn them on."
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Search articles",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Search articles”, press “Show”, then “Write a search article”."
                  },
                  {
                    "text": "Enter a “Topic (optional)” and press “Start the run”. This makes only the research brief."
                  },
                  {
                    "text": "When “Research brief” shows “Done”, press “Write the draft”. The article then waits for approval."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Limit",
                "body": "A campaign can have up to 10 search articles."
              }
            ]
          },
          {
            "id": "3.3",
            "title": "Follow runs in Command",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Command”, read “Waiting on someone” and “Runs”. They refresh about every 10 seconds. The section also shows the AI cost of finished runs so far."
                  },
                  {
                    "text": "Press “Show graph” on a run."
                  },
                  {
                    "text": "With the graph open, a failed run offers “Resume from the failed step”: press it and confirm with “Resume”. A finished run offers “Replay this run”; a replay sends nothing and spends nothing."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Variants are for reading",
                "body": "If the “Variants” section is shown, you can open a set and switch between versions. Sets cannot be created or edited here."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.2.0"
  },
  {
    "id": "campaign-studio-campaign-review",
    "category": "marketing",
    "title": "Campaign Studio: The Review Step and Review Policy",
    "description": "Decide the drafts that are waiting, know what approving each channel creates, and set how much of a campaign may run without asking.",
    "hero": {
      "title": "The Review Step",
      "subtitle": "What waits for a person, and how to change what has to wait"
    },
    "goal": "Learn to decide what is waiting on a campaign, and to set a review policy that matches how much you trust each step to run alone.",
    "learningObjectives": [
      "Approve or reject a waiting draft",
      "Know what approval creates for each channel",
      "Choose a review level for a campaign",
      "Customize single steps and know who may loosen them"
    ],
    "prerequisites": [
      "A campaign with drafts (see “Campaign Studio: The Create Step”)",
      "Permission to respond to approvals",
      "For review policy: the feature “Campaign autonomy policy” turned on by a workspace admin (it is off by default)"
    ],
    "estimatedMinutes": 10,
    "difficulty": "intermediate",
    "surfaces": [
      "/campaign-studio/campaigns/*/review"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Decide what is waiting",
        "goal": "Clear the decisions on this campaign.",
        "outcome": "Nothing is waiting for a decision on this campaign.",
        "steps": [
          {
            "id": "1.1",
            "title": "Approve or reject",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open a campaign and press “Review” in the numbered row under its title. “Waiting for a decision” lists the drafts and steps on this campaign that need a person."
                  },
                  {
                    "text": "Page and email approvals raised by a launch are not listed here. Press “Open the inbox” for those."
                  },
                  {
                    "text": "Read the evidence on a card, then approve or reject it. Rejecting asks you to confirm and ends that run: run the channel again on the Create step."
                  },
                  {
                    "text": "The card leaves the list and the steps row updates."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Reasons are given on the Create step",
                "body": "These cards have no note field. To say why something is wrong, reject single items with a reason on the Create step before you decide here."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "When you cannot approve your own step",
                "body": "You can approve a channel draft you started. With the review policy on, you cannot approve a policy step you requested, such as the core message, unless you are the only admin. To pass a decision on, press “Ask someone else to decide” on the card, pick a person and say why."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "What approval creates",
            "content": [
              {
                "type": "prose",
                "text": "Approving a channel draft creates drafts in the place that channel is published from. It does not put anything in front of customers or spend by itself."
              },
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Landing page",
                    "desc": "A draft page in the CMS."
                  },
                  {
                    "label": "Ad variants",
                    "desc": "With an ad account chosen on the Plan step, one paused campaign on that platform. With none chosen, an ad-copy document. A spending limit may ask for one more approval first."
                  },
                  {
                    "label": "Email sequence",
                    "desc": "Draft email campaigns."
                  },
                  {
                    "label": "Creative briefs",
                    "desc": "Drafts on the Creative Briefs page."
                  },
                  {
                    "label": "Social posts",
                    "desc": "A draft calendar document."
                  },
                  {
                    "label": "Text messages (SMS)",
                    "desc": "Message templates."
                  }
                ]
              }
            ]
          },
          {
            "id": "1.3",
            "title": "Client requests",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "When “Client requests” is shown, press “Open in Operations” to deal with a request there."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Review policy",
        "description": "A review policy says, for each kind of step, whether it runs alone, tells people afterwards, needs approval or is blocked. This section appears when the review policy feature is on. Channel drafts always wait for a person, whatever the level: the policy covers the core message and the steps after drafting.",
        "goal": "Match the amount of review to the campaign.",
        "outcome": "The campaign has a policy you chose on purpose.",
        "steps": [
          {
            "id": "2.1",
            "title": "Pick a level",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Review policy”, under “How much runs on its own”, pick a level."
                  },
                  {
                    "text": "Press “Apply this level”. The page confirms with “Review policy saved.”."
                  }
                ]
              },
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Review everything",
                    "desc": "Only writing drafts runs alone. Everything else waits for a person. This applies when nothing else is set, but new clients start on Guarded, so most campaigns follow that. The chip beside the title says where the policy comes from."
                  },
                  {
                    "label": "Guarded",
                    "desc": "The plan, creative review, launching ads, email campaigns, social posts and any budget increase need approval. Publishing pages and sending text messages are set to tell people afterwards, but in practice text messages and pages submitted at launch also ask for approval."
                  },
                  {
                    "label": "Autopilot",
                    "desc": "The core message runs and people are told. Launching ads, budget increases, reports, journeys, vendor steps and resuming email still need approval. So does any step whose risk is not known, which today includes social posts and text messages."
                  }
                ]
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Customize single steps",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Customize steps”."
                  },
                  {
                    "text": "Set each step to “Runs on its own”, “Tells people after”, “Needs approval” or “Blocked”."
                  },
                  {
                    "text": "Choose who approves: “Owners”, “Admins” or “Editors”. The choice applies to every step."
                  },
                  {
                    "text": "Press “Save policy”. A refusal means you tried to loosen a step without being an admin of the client, or someone else changed the policy first: reload and try again."
                  },
                  {
                    "text": "To drop the campaign’s own policy, press “Use the client's default”. It shows only when the campaign has its own policy."
                  }
                ]
              }
            ]
          },
          {
            "id": "2.3",
            "title": "What a policy cannot loosen",
            "content": [
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Only an admin of the client can make steps run with less review"
                  },
                  {
                    "label": "Launching ads always needs approval"
                  },
                  {
                    "label": "Resuming email sending always needs approval"
                  },
                  {
                    "label": "A paused campaign cannot send, post or spend"
                  },
                  {
                    "label": "Nobody can approve their own request, except a sole admin"
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Risk rules can be changed",
                "body": "The levels also hold steps with large spend, a large audience, a regulated category, a serious finding or a first post to a new destination. An admin can change those thresholds under “Customize steps”, so do not treat them as fixed. A step with a missing fact counts as risky and waits for approval."
              }
            ]
          },
          {
            "id": "2.4",
            "title": "Veto a step in its review window",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "When “Waiting out a review window” is shown, a step will run unless someone stops it. Press “Veto”, add a “Reason (optional)” and confirm."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "You may never see this section",
                "body": "None of the three levels sets a review window, and the step editor has no field for one, so this list is usually empty."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.1.0"
  },
  {
    "id": "campaign-studio-campaign-launch",
    "category": "marketing",
    "title": "Campaign Studio: The Launch Step and Autopilot",
    "description": "Work through the launch checklist, launch a campaign now or at a set time, read what went live, and use Autopilot to draft a whole campaign.",
    "hero": {
      "title": "The Launch Step",
      "subtitle": "What launching does, in what order, and what still waits for you"
    },
    "goal": "Learn to read the launch checklist, start a launch, schedule one, and tell exactly which parts of a campaign went out.",
    "learningObjectives": [
      "Read the launch checklist and fix what is missing",
      "Launch a campaign and approve what it asks for",
      "Schedule a launch for later",
      "Read the launch state of pages, emails and ads",
      "Draft a campaign with Autopilot"
    ],
    "prerequisites": [
      "A campaign whose channel drafts are approved (see “Campaign Studio: The Review Step and Review Policy”)",
      "The Campaign Autopilot feature turned on: without it the Launch step has no launch button",
      "Permission to edit the client"
    ],
    "estimatedMinutes": 12,
    "difficulty": "intermediate",
    "surfaces": [
      "/campaign-studio/campaigns/*/launch"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Get ready",
        "goal": "Know what is missing before you launch.",
        "outcome": "Nothing on the checklist is marked Missing.",
        "steps": [
          {
            "id": "1.1",
            "title": "The launch checklist",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open a campaign and press “Launch” in the numbered row under its title. Read “Launch checklist”. Each item is “Ready”, “Missing”, “Recommended” or “Advice”."
                  },
                  {
                    "text": "Press “Fix” on an item to go where it is set. When the ad account item says to choose one, “Fix” opens the Plan step. To connect an account, or to turn on a channel’s feature, ask a workspace admin."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Check ad account and channel items yourself",
                "body": "The launch button is held back by the brief items and by channel drafts that are still drafting, waiting or rejected. It does not check the ad account and channel feature items, even though the checklist marks them as required. Make sure they are Ready before you launch."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "What the launch will create",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read “What this launch will create”: what each channel will produce and a minimum AI cost. It is information only."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Launch",
        "goal": "Start the launch and approve what it asks for.",
        "outcome": "The campaign is Live.",
        "steps": [
          {
            "id": "2.1",
            "title": "Launch now",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Go live”, read the plan, then press “Launch campaign”."
                  },
                  {
                    "text": "Press “Open the inbox”. If there are paused ads, approve the spend first."
                  },
                  {
                    "text": "Return to the inbox afterwards: the page and email approvals appear only after the ad approval."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "What the launch does, in order",
                "body": "It checks the plan again, asks to turn on the paused ads and waits for that approval, submits the draft pages (approving publishes them), submits the draft emails (approving sends them), then marks the campaign Live. Social posts and text messages are not sent by the launch."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Live does not mean everything went out",
                "body": "The campaign is marked Live without waiting for the page and email approvals, and even if a page or email could not be submitted (for example, no sender address). If the ad spend is rejected, the run stops before pages and emails and the campaign is not marked Live. Check the launch state below, your inbox, and the run under Command on the Create step, before you tell anyone it is all out."
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "No ads to turn on?",
                "body": "If “Go live” says “No ad campaign was created on a platform, so nothing is turned on.”, no ad account was chosen on the Plan step when the ads were approved, or it was not connected, so your ads are a document. Use “Download for upload” on the Create step and upload them yourself. Choosing an account now does not send ads that are already approved."
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Who can approve",
                "body": "Approving a page needs publishing rights. Approving an email needs an admin of the client or a named approver."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "When the button is held back",
            "content": [
              {
                "type": "prose",
                "text": "The reasons are listed under “Not ready to launch”."
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "The campaign is paused, completed or archived"
                  },
                  {
                    "label": "The brief is not linked or not complete"
                  },
                  {
                    "label": "A channel is still drafting, waiting for review, or was rejected: run a rejected one again on the Create step"
                  },
                  {
                    "label": "You can see the plan but lack edit access to this client"
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "A channel you never drafted does not hold the launch back",
                "body": "The campaign goes Live without it. In the plan, look for a channel marked “no recorded review for this channel”."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Launch later",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Launch later”, set “Launch at” and press “Schedule launch”."
                  },
                  {
                    "text": "Use “Change time” or “Cancel scheduled launch” to alter it. The control is hidden on a campaign that is paused, completed or archived, and a campaign that is already live cannot be scheduled."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Readiness is checked when the time comes",
                "body": "Readiness is not checked when you set the time. At the scheduled moment the launch runs its checks, as the person who scheduled it. If it is not ready, it does not start, and the page says why. The time can be from a minute to 366 days ahead; launching now cancels a schedule."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "After the launch",
        "goal": "See exactly what is out.",
        "outcome": "You can state the status of every page, email and ad.",
        "steps": [
          {
            "id": "3.1",
            "title": "Read the launch state",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Launch state”, use “Open Pages”, “Open Email”, “Open Documents” and “Open Creative Briefs” to see what each channel produced."
                  },
                  {
                    "text": "For ads, read what turned them on or paused them (such as the launch or a person) and the platform’s last reported state. “Change history” lists each change. Both appear only once ads exist on a platform."
                  },
                  {
                    "text": "To relaunch after a pause: set “Status” to “Live”, open the Launch step, press “Launch campaign” and approve the spend again."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Not every platform reports back",
                "body": "For some platforms the page says live status is not available yet. Check those ads on the platform itself."
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Autopilot",
        "description": "Autopilot is on the campaign’s Overview, not on the Launch step. It drafts a campaign end to end; it does not launch one.",
        "goal": "Draft every channel in one run.",
        "outcome": "Drafts for the whole campaign, waiting for review.",
        "steps": [
          {
            "id": "4.1",
            "title": "Run Autopilot",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Overview” and find Autopilot."
                  },
                  {
                    "text": "Read its checklist. Fix what is required, then press “Check again”."
                  },
                  {
                    "text": "Press “Launch autopilot”. In the dialog, optionally choose “AI key for this run”, then press “Run”."
                  },
                  {
                    "text": "Approve the core message first, on the Brief step or in the inbox. The channels are drafted after that. With the review policy on, someone else may have to approve it."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Autopilot only drafts",
                "body": "Nothing is published and nothing is spent on ads. Drafting does use your AI key. Here every required checklist item holds the button back, including the ad account and channel features."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.1.0"
  },
  {
    "id": "campaign-studio-campaign-measure",
    "category": "marketing",
    "title": "Campaign Studio: The Measure Step",
    "description": "Read one campaign’s results against its goal, bring in missing numbers, set up a test, and start the follow-up campaign.",
    "hero": {
      "title": "The Measure Step",
      "subtitle": "What the campaign achieved, and what to do next"
    },
    "goal": "Learn to read a campaign’s results, fix an empty results card, and use what you learned for the next campaign.",
    "learningObjectives": [
      "Read spend, cost and return against the goal",
      "Bring in results when the card is empty",
      "Set up an experiment from the campaign",
      "Decide a budget reallocation plan",
      "Start a follow-up campaign"
    ],
    "prerequisites": [
      "A launched campaign with a goal",
      "The feature “Campaign Connectors & Performance” turned on by a workspace admin, to see results",
      "Optional: Campaign Intelligence, Experiments and Funnels, for the cards that depend on them"
    ],
    "estimatedMinutes": 8,
    "difficulty": "beginner",
    "surfaces": [
      "/campaign-studio/campaigns/*/measure"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Read the results",
        "goal": "Know how the campaign did against its goal.",
        "outcome": "You can state spend, cost per order and return, and how each ad platform did.",
        "steps": [
          {
            "id": "1.1",
            "title": "The results card",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open a campaign and press “Measure” in the numbered row under its title. Read “Results”: “Spent”, progress toward the goal, “Cost per order” and “Return on ad spend”."
                  },
                  {
                    "text": "Read “By channel” for spend, conversions, revenue and return on each ad platform. Cost per order is not broken down there."
                  },
                  {
                    "text": "Read “Unusual changes”, when shown, for results that moved sharply, and the budget pace line for whether spend is on pace or over budget."
                  },
                  {
                    "text": "Press “Sync now”, when it is shown, to read the latest numbers from a connected platform."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "“Not reported” is not zero",
                "body": "It means no record supplied that figure. Do not read it as nothing spent or nothing sold."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "When there are no results",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Import results” to load an export from the ad platform."
                  },
                  {
                    "text": "Press “Connect a platform” to set up live sync."
                  },
                  {
                    "text": "If the card could not load, press “Try again”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "If the card asks for a feature",
                "body": "Results need Campaign Connectors. Ask a workspace admin to turn it on. Both buttons open Campaign Performance, and both are hidden while that feature is off; see “Campaign Studio: Campaign Performance”."
              }
            ]
          },
          {
            "id": "1.3",
            "title": "Ask and compare",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "If Campaign Intelligence is on, press “Ask the Analyst” to ask about the numbers in chat. Name this campaign in your question: the chat does not know which one you came from."
                  },
                  {
                    "text": "Press “Budget across all campaigns” to see this campaign beside the others in Campaign Intelligence."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Act on what you learned",
        "goal": "Turn results into the next decision.",
        "outcome": "A test, a budget move or a follow-up campaign is under way.",
        "steps": [
          {
            "id": "2.1",
            "title": "Set up a test",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In the results card, press “Set up the experiment”. A form opens with the client and the funnel page to test filled in."
                  },
                  {
                    "text": "If a test already exists, press “Open the experiment”. An older test shows “Open the funnel” instead."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "“Nothing to test yet”",
                "body": "A test needs a published funnel for this campaign. The test card is hidden when Experiments or Funnels is off."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Decide a budget move",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "When “Budget reallocation plans” is shown, press “Approve” or “Not now” on a plan."
                  },
                  {
                    "text": "Press “Apply plan” once it is approved. This changes real daily budgets on the ad platform. The button shows earlier too, and pressing it then only says approval is needed."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Where plans come from",
                "body": "Plans are proposed in Campaign Intelligence; see “Campaign Studio: Campaign Intelligence”. A plan that is not approved cannot be applied, and a plan expires 7 days after it is proposed."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Start the follow-up",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “When this campaign ends”, press “Start a follow-up campaign”."
                  },
                  {
                    "text": "A new draft campaign opens at its Brief step, ready for you to edit. This needs the feature “Personas & Campaign Brief”, and your plan’s limits can refuse it."
                  },
                  {
                    "text": "To end this campaign, set “Status” to “Paused” first and check that the ads stopped, then set it to “Completed”. “Completed” alone leaves ads running."
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-plan-editor",
    "category": "marketing",
    "title": "Campaign Studio: The Campaign Plan Editor",
    "description": "Lay out a campaign plan as channels, funnel stages and content assets, save versions of it, and link it to a campaign.",
    "hero": {
      "title": "The Campaign Plan Editor",
      "subtitle": "Channels, funnel stages and assets in one plan"
    },
    "goal": "Learn to create a plan, edit its three parts, save and restore versions, and connect the plan to the campaign it belongs to.",
    "learningObjectives": [
      "Create, open and rename a campaign plan",
      "Add and edit channels, funnel stages and assets",
      "Save, and restore an earlier version",
      "Link a plan to a campaign and unlink it"
    ],
    "prerequisites": [
      "The feature “Campaign plans (canvas)” turned on (it is on by default)",
      "Documents turned on, to create a plan by hand",
      "Permission to edit; without it the plan opens for viewing only"
    ],
    "estimatedMinutes": 10,
    "difficulty": "intermediate",
    "surfaces": [
      "/campaign-studio/plans"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Get a plan",
        "goal": "Open a plan in the editor.",
        "outcome": "The editor is open on your plan.",
        "steps": [
          {
            "id": "1.1",
            "title": "Create one from Documents",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Documents from the Workspace section of the menu and press “New document”."
                  },
                  {
                    "text": "Under “Design”, choose “Campaign plan”."
                  },
                  {
                    "text": "Enter a “Name” and press “Create and open”. The plan opens with one email channel called “New channel”."
                  },
                  {
                    "text": "To come back to a plan later, open Documents and click it. Plans are listed there with your other documents."
                  }
                ]
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Or open one made in chat or linked to a campaign",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In chat, ask the Campaign Planner for a campaign. On the campaign card in its reply, press “Open in editor”."
                  },
                  {
                    "text": "On a campaign’s Plan step, the “Plans” section lists the plans linked to it. Press “Open plan”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Asked to pick a workspace?",
                "body": "If you belong to several workspaces, the editor may ask which one the plan is in. Press the button for the right workspace."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Edit the plan",
        "description": "The left side adds things. The board in the middle draws the funnel stages only. The “Outline” lists every channel, stage and asset: click one there to edit it in “Properties” on the right.",
        "goal": "Describe the campaign as channels, stages and assets.",
        "outcome": "A plan with a goal, an audience and at least one of each part.",
        "steps": [
          {
            "id": "2.1",
            "title": "Objective and audience",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "To rename the plan, edit the name at the left of the toolbar."
                  },
                  {
                    "text": "Click an empty area so nothing is selected."
                  },
                  {
                    "text": "In “Properties”, fill in “Objective” and “Audience”."
                  }
                ]
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Channels, funnel stages and assets",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Channels”, press “Channel”. Fill in “Channel name” and “Type” (both required), and optionally “Tactic” and “Budget”."
                  },
                  {
                    "text": "Under “Funnel”, press “Funnel stage”. Choose the “Stage” (required), write a “Description” and list “KPIs (one per line)”, up to 8."
                  },
                  {
                    "text": "Under “Assets”, press “Asset”. In “Channel”, type the channel’s name exactly as it appears in its “Channel name”. Then fill in “Format”, “Headline”, “Body” and “Call to action”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "A new plan’s board looks empty",
                "body": "The board shows “No funnel stages yet — add one to map the journey.” until you add a stage. Your channel is still there: find it in the “Outline”."
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Limits",
                "body": "A plan holds up to 40 channels, 12 funnel stages and 60 assets. An add button greys out at its limit, and the last channel cannot be deleted."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Arrange and switch views",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Select an item in the “Outline”. In “Properties”, the arrow icons “Move up” and “Move down” reorder it and the copy icon “Duplicate component” copies it. Hover over an icon to see its name."
                  },
                  {
                    "text": "Press “Delete element” below the fields to remove the item."
                  },
                  {
                    "text": "Made a mistake? Press the “Undo” icon in the toolbar, or “Redo” to bring the change back."
                  },
                  {
                    "text": "In the board view, drag a stage card, or select it and nudge it with the arrow keys."
                  },
                  {
                    "text": "Use the view button to switch between the board and a read-only rendering of the whole plan. The button names the view you are in: “Graph” for the board, “Edit” for the read-only view. In either view you edit in “Properties”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Connections follow the order",
                "body": "The lines between stages follow their order in the list. They cannot be drawn or deleted by hand; reorder the stages instead."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Save and restore",
        "goal": "Keep your work and get an old version back.",
        "outcome": "Your plan is saved and you can undo a bad change.",
        "steps": [
          {
            "id": "3.1",
            "title": "Save",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "While you have changes, the toolbar shows “Unsaved”. Press “Save”."
                  },
                  {
                    "text": "When the save lands, “Unsaved” disappears and the version number goes up."
                  },
                  {
                    "text": "If a message says the plan was saved with reference warnings, it is saved, but an asset names a channel that does not exist. Correct the asset’s “Channel” and save again."
                  },
                  {
                    "text": "If an error appears and “Unsaved” stays, fix what the message names (for example more than 8 KPIs on a stage) and press “Save” again."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "If the plan changed elsewhere",
                "body": "The editor refuses to save over someone else’s newer version. “Reload latest” loads theirs and discards your unsaved edits, so copy anything you need first. Leaving the editor by a link or the back button also drops unsaved edits without asking: save before you leave."
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Restore a version",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Save” first: restoring discards unsaved edits."
                  },
                  {
                    "text": "Press “History”. On a narrow window it is under “More actions”."
                  },
                  {
                    "text": "Press “What changed?” on a version to compare it."
                  },
                  {
                    "text": "Press “Restore” on the version you want, then “Restore” again to confirm. The old version becomes a new, latest version, and the editor confirms with “Version restored.”."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Link the plan to a campaign",
        "description": "A linked plan shows on its campaign’s Plan step. The link controls appear when the campaign list is turned on and you may edit the plan; otherwise you see only the chip.",
        "goal": "Connect the plan to the campaign it describes.",
        "outcome": "The toolbar chip names the campaign.",
        "steps": [
          {
            "id": "4.1",
            "title": "Link, move or unlink",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "When the chip reads “Not in a campaign”, press “Link to a campaign”."
                  },
                  {
                    "text": "Choose the “Campaign” and press “Link plan”. Archived campaigns are not offered."
                  },
                  {
                    "text": "The chip now reads “Part of” and the campaign’s name. Save your work, then press the chip to open that campaign."
                  },
                  {
                    "text": "Press “Change” to move the plan to another campaign."
                  },
                  {
                    "text": "Press “Unlink” and confirm to detach it. The plan and the campaign are both kept."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "From the campaign side",
                "body": "On a campaign’s Plan step, press “Link a plan”, choose the “Plan” and press “Link plan”. A plan belongs to one campaign: linking one that is already in another campaign moves it."
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Delete a plan",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Delete plan” in the toolbar and confirm."
                  },
                  {
                    "text": "The message says “Plan deleted.”, and you land on the app’s home page."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Only the plan is deleted",
                "body": "This removes the plan and its version history for good. The campaign it was linked to is not deleted."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.1.0"
  },
  {
    "id": "campaign-studio-operations",
    "category": "marketing",
    "title": "Campaign Studio: Clients and Change Requests",
    "description": "Add a client, finish its setup, then ask for a change to a client page, read exactly what will change, and approve it.",
    "hero": {
      "title": "Clients and Change Requests",
      "subtitle": "Ask for a change, see the before and after, approve, and get proof it was written"
    },
    "goal": "Learn the Operations page: adding and setting up a client, the difference between preview and live, and the life of a change request from asking to done.",
    "learningObjectives": [
      "Add a client and finish its setup",
      "Know what preview and live mean",
      "Add a page and ask for a change to it",
      "Read the before and after and send it for review",
      "Approve or reject a change",
      "Go live after rehearsing in preview"
    ],
    "prerequisites": [
      "The feature “Campaign operations” turned on by a workspace admin, and at least one CMS page for the client",
      "To add clients and change client settings: a workspace admin",
      "To ask for changes: permission to edit the client",
      "To approve: an owner, admin or editor of the client, signed in to their own account"
    ],
    "estimatedMinutes": 18,
    "difficulty": "intermediate",
    "surfaces": [
      "/campaign-ops"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Add and set up a client",
        "goal": "Have a client ready to receive changes.",
        "outcome": "A client is selected and its setup list is complete.",
        "steps": [
          {
            "id": "1.1",
            "title": "Add a client",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu and press “Clients” under “Library”. If your menu shows Operations instead of Campaign Studio, open that."
                  },
                  {
                    "text": "Press “Add a client”. Only workspace admins see this button."
                  },
                  {
                    "text": "Choose “New client” and fill in “Client name”, or choose “Existing organization”, pick the “Organization” and check the “Client name” that is filled in for you."
                  },
                  {
                    "text": "Press “Add a client”. The dialog closes and you can keep working while the client is added."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "A new client starts in preview",
                "body": "It is selected automatically, in preview, with agency approval. If the outcome could not be confirmed, press “Check client list” before trying again, so you do not add it twice. If a notice says the client limit is reached, your plan’s client count is used up: press “See your plan”. Archived clients are not counted."
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Working on your own business?",
                "body": "Press “Set up your own business” once. You can then copy your workspace brand kit to it with “Use your workspace brand kit for it”."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Finish the setup list",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Choose the client in “Client”, then find “Setup” further down the page."
                  },
                  {
                    "text": "Read the rows: “Domain”, “Brand”, “Tracking”, “Email sender” and “Integrations”. Each shows “Done”, “Needs attention”, “Not set up” or “Off”."
                  },
                  {
                    "text": "On a row that is not “Done”, press “Fix” to open the page where it is set, for this client. Rows marked “Off” are not counted."
                  },
                  {
                    "text": "Come back and press “Check now”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Check now has a short wait",
                "body": "A client can be checked again 30 seconds after the last check. Checking needs edit access to the client; without it you can still read the list."
              }
            ]
          },
          {
            "id": "1.3",
            "title": "Preview and live",
            "content": [
              {
                "type": "prose",
                "text": "In preview you can ask, review and approve changes, but no page is changed. Use it to rehearse. Live writes approved changes to the client’s pages."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read the chip beside the client: “Preview” or “Live”."
                  },
                  {
                    "text": "When the client is ready, a workspace admin presses “Switch to live” and confirms."
                  },
                  {
                    "text": "“Switch back to preview” returns to rehearsing."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Ask for a change",
        "goal": "Turn a plain-language request into a prepared change.",
        "outcome": "A card under “In progress” is ready to send for review.",
        "steps": [
          {
            "id": "2.1",
            "title": "Add the pages a request may change",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "On the “Requests” tab, under “Pages to include”, press “Add a page”."
                  },
                  {
                    "text": "Choose the “Page” and edit its “Name in requests”."
                  },
                  {
                    "text": "Under “Editable parts”, tick the parts a request may change. Requests can change only the parts you tick."
                  },
                  {
                    "text": "Press “Add page”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "What this dialog covers",
                "body": "It adds pages from the CMS. This page has no control to remove a page from the list."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Describe the change",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Ask for a change”, write what you want in “Describe the change”."
                  },
                  {
                    "text": "Untick any page the change should leave alone. All start ticked. A request can cover up to 10 pages and 2,000 characters."
                  },
                  {
                    "text": "Press “Submit”. A card appears under “In progress”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "If it looks like a repeat",
                "body": "The page warns “This looks like a request you already made”. Explain in “Why send it again?” and press “Send anyway”, or press “Keep the earlier one”."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Follow the card",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Reading your request",
                    "desc": "The request is being understood. Wait."
                  },
                  {
                    "label": "Needs an answer",
                    "desc": "A fact is missing. Type or pick an answer to every question on the card, then press “Answer”."
                  },
                  {
                    "label": "Preparing the change",
                    "desc": "The before and after are being worked out."
                  },
                  {
                    "label": "Ready to send for review",
                    "desc": "The change is prepared. Go to the next phase."
                  },
                  {
                    "label": "Nothing to change",
                    "desc": "Shown under “Needs attention”. Nothing in the chosen pages matched. Press “Edit request” and quote the text to change. To use a different page, send a new request."
                  },
                  {
                    "label": "Could not prepare this change",
                    "desc": "Shown under “Needs attention”. Press “Edit request”, reword it, and press “Send updated request”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "The board refreshes itself",
                "body": "The lists update about every 15 seconds while the tab is visible. Most confirmations on this page are announced to screen readers only: watch the card move instead of waiting for a message."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Review and approve",
        "goal": "Check the exact change and decide it.",
        "outcome": "The change is written and confirmed, or rejected.",
        "steps": [
          {
            "id": "3.1",
            "title": "Read the before and after",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Find the card “Ready to send for review”. Everything is shown on the card; it does not open."
                  },
                  {
                    "text": "For each page, read “Before” and “After”. Removed text is marked in Before and added text in After. An empty value reads “(empty)”."
                  }
                ]
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Send it for review",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Optionally set “Review due (optional)”, between one hour and 13 days from now."
                  },
                  {
                    "text": "Press “Send for review”. The card moves to “Waiting for review” and reads “Waiting for approval”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "A due time is a reminder only",
                "body": "Once it passes the card shows “Overdue”. It never approves or rejects on its own."
              }
            ]
          },
          {
            "id": "3.3",
            "title": "Approve or reject",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Approve”."
                  },
                  {
                    "text": "For a live client, a job card shows “Writing the change”, then appears under “Done recently” with how many pages were confirmed."
                  },
                  {
                    "text": "For a client in preview, the card appears under “Needs attention” as “Some pages need attention”, and each page reads “Preview: not written”. That is expected: nothing is written in preview."
                  },
                  {
                    "text": "Or press “Reject”, add a “Reason (optional)”, and press “Reject change”. Rejected changes leave the board."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "You cannot approve your own request",
                "body": "If you wrote the request or sent it for review, someone else must approve it, unless you are the only person who can."
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "No Approve button?",
                "body": "If this client approves its own changes, you see “Send to client” instead. If both sides must approve, nothing is written until the client approves too. See “Campaign Studio: Client Approvals, Collaborators and Reports”."
              }
            ]
          },
          {
            "id": "3.5",
            "title": "Go live after rehearsing",
            "content": [
              {
                "type": "prose",
                "text": "A change approved in preview is never written later. After you switch the client to live, ask for it again."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Switch to live” beside the client and confirm."
                  },
                  {
                    "text": "Submit the request again. If the repeat warning appears, press “Send anyway”."
                  },
                  {
                    "text": "Send it for review and approve it. This time the pages are written."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Two settings for admins",
                "body": "Beside the client, “Review policy” sets what needs a person’s approval (it needs the feature “Campaign autonomy policy”). “Outside AI agents” sets whether outside AI tools may read campaigns or request changes: choose a level and press “Apply”."
              }
            ]
          },
          {
            "id": "3.4",
            "title": "When a card needs attention",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Out of date",
                    "desc": "The page, the request or the approval rules changed after the change was prepared. The card gives the reason and has no button. Submit the same request again under “Ask for a change”; when the repeat warning appears, fill in “Why send it again?” and press “Send anyway”."
                  },
                  {
                    "label": "Some pages need attention",
                    "desc": "Not every page could be written. Read each page’s reason on the card, such as “Someone edited this after it was prepared”. Check the page, then ask again. The card has no retry button."
                  },
                  {
                    "label": "Couldn't load your clients",
                    "desc": "This replaces the whole page. It is a failed load, not an empty list. Press “Try again”."
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-client-approvals-and-reports",
    "category": "marketing",
    "title": "Campaign Studio: Client Approvals, Collaborators and Reports",
    "description": "Let a client approve changes from a link, bring in outside collaborators safely, keep notes the agents remember, and send client reports.",
    "hero": {
      "title": "Working With the Client",
      "subtitle": "Approval links, collaborators, client memory, reports and the campaign team"
    },
    "goal": "Learn the parts of Operations that involve people outside your team, and the ones that shape what the agents know and who does the work.",
    "learningObjectives": [
      "Add client approvers and choose who approves",
      "Send a change to the client and know what they see",
      "Invite a collaborator and review the files they send",
      "Manage client memory",
      "Create, publish and send a client report",
      "Change which agent fills a role for a client"
    ],
    "prerequisites": [
      "A client already added (see “Campaign Studio: Clients and Change Requests”)",
      "A workspace admin, for approvers, collaborators and erasing memory",
      "The feature “Campaign operations”, plus as needed “Client approval portal”, “External collaborators” and “Client reports”",
      "To publish reports: also “Campaign Studio — orchestration” and “Campaign autonomy policy”, and a client that is live"
    ],
    "estimatedMinutes": 18,
    "difficulty": "advanced",
    "surfaces": [
      "/campaign-ops"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Client approval",
        "description": "This phase needs the Client approval portal feature. To reach the page, open Campaign Studio from the Marketing section of the menu and press “Clients” under “Library”; if your menu shows Operations instead, open that. Below the tabs the page runs in this order: “Setup”, “Client reports”, “Files from collaborators”, the collaborators, “Collaborator activity”, then client memory.",
        "goal": "Have the client approve a change without an account.",
        "outcome": "A change approved by the client from a link.",
        "steps": [
          {
            "id": "1.1",
            "title": "Add client approvers",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open “Client approvers” near the top of the page."
                  },
                  {
                    "text": "Fill in “Name” and “Email” and press “Add approver”. A client can have up to 20."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Approvers are people outside your workspace",
                "body": "A member of your workspace cannot be added as a client approver. Removing an approver takes effect at once, with no confirmation. The only approver cannot be removed while the client approves: press “Switch back to agency approval” first."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Choose who approves",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Switch to client approval",
                    "desc": "The client decides. Needs at least one client approver."
                  },
                  {
                    "label": "Require both agency and client",
                    "desc": "Both must approve, in either order. Needs at least one client approver and working email."
                  },
                  {
                    "label": "Switch back to agency approval",
                    "desc": "Your team decides, as at the start."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Changing this closes open reviews",
                "body": "Changing who approves closes any change that is in review now: it moves to “Needs attention” as “Out of date”. There is no confirmation before the switch. To review it under the new rules, submit the same request again and, if the repeat warning appears, press “Send anyway”."
              }
            ]
          },
          {
            "id": "1.3",
            "title": "Choose who votes for the agency",
            "content": [
              {
                "type": "prose",
                "text": "When both sides must approve, “Who votes for the agency” appears. Owners, admins and editors always vote."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Create the custom role in the client’s organization first; without one there is nothing to tick."
                  },
                  {
                    "text": "Press “Name other roles”."
                  },
                  {
                    "text": "Tick up to 10 custom roles. A role that cannot respond to approvals is greyed out."
                  },
                  {
                    "text": "Press “Save roles”. Open reviews of this client are closed."
                  }
                ]
              }
            ]
          },
          {
            "id": "1.4",
            "title": "Send a change to the client",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Set client approval first (step 1.2), then press “Send for review” on the change."
                  },
                  {
                    "text": "On its card, press “Send to client”. If only the client approves, someone other than the person who asked for the change must do this, unless nobody else can approve."
                  },
                  {
                    "text": "Check the delivery line. If a link was not emailed, press “Copy link” and send it yourself."
                  },
                  {
                    "text": "To replace the links, press “Make new links”. The old ones stop working. After a reload the button reads “Send to client” again and does the same."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "What the client sees",
                "body": "The link opens without an account and lasts 7 days. The client may be asked to confirm their email with a 6-digit code. They read what was asked for and what will change, then press “Approve this change”, or “Request changes” with a comment. Codes expire after 10 minutes, and five wrong codes lock the link: send a new one."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "After the client answers",
                "body": "If the client approves, the change is written, or waits for your approval when both must approve. If they request changes, the card leaves the board and this page does not show their comment: ask them what to change, then send a new request. A client who sees “This link no longer works” needs a new link; so does one who sees “This change was updated”."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Outside collaborators",
        "description": "This phase needs the External collaborators feature. Inviting and giving access need a workspace admin; reviewing files needs only edit access to the client.",
        "goal": "Give a vendor or freelancer limited, time-boxed access.",
        "outcome": "A collaborator with access to exactly what they need.",
        "steps": [
          {
            "id": "2.1",
            "title": "Invite a collaborator",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Invite a collaborator”, set the “Type” and fill in “Name”, “Email” and “Company (optional)”."
                  },
                  {
                    "text": "Press “Create invite” and copy the link straight away."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "The link is shown once",
                "body": "It works once and expires in 7 days. The app does not email it: send it to the collaborator yourself. They must sign in with the email address you entered."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Give and take back access",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Give access” on the collaborator."
                  },
                  {
                    "text": "Choose what in “To”, how long in “For” (7, 30, 90 or 180 days) and what they may do in “They can”, then press “Give access”. There must be an active campaign or an approved brief to give access to."
                  },
                  {
                    "text": "Use “Take back” to end one grant, “Suspend” to pause the person and “Reactivate” to restore them. “Remove” asks you to confirm and ends all of their access."
                  },
                  {
                    "text": "After a client is archived and brought back, its collaborators stay suspended: press “Reactivate” for each."
                  },
                  {
                    "text": "Read “Collaborator activity” for a record of what each collaborator did, newest first."
                  }
                ]
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Review files they send",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Files from collaborators”, press a file name to download and check it."
                  },
                  {
                    "text": "Press “Accept into the media library” to keep the files."
                  },
                  {
                    "text": "Or press “Reject”, fill in “Why (the collaborator sees this)”, and press “Reject files”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Check files marked “Not virus-scanned”",
                "body": "That chip means at least one file in the submission was not scanned. Open the files with care before accepting them."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Client memory and the team",
        "goal": "Shape what the agents know about a client and which agent does each job.",
        "outcome": "Notes the agents will use, and the right agent in each role.",
        "steps": [
          {
            "id": "3.1",
            "title": "Notes and what the agents search",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "At the bottom of the page, find the section headed Client memory, followed by the client’s name. Type under “Add a note” and press “Add note”. “Edit” appears only on notes a person wrote."
                  },
                  {
                    "text": "Under the heading that starts “Waiting for review”, press “Approve” or “Reject” on what an agent proposed to remember."
                  },
                  {
                    "text": "Under “Knowledge the agents search”, tick the collections to use and press “Save choice”."
                  },
                  {
                    "text": "Read “What the agents wrote”. Each item is marked “Unverified” or “Verified”."
                  },
                  {
                    "text": "To ask a question about the client, press “Ask the team” beside the heading."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Removing and erasing",
                "body": "“Remove” deletes a note at once, with no confirmation. “Erase client memory” is for workspace admins and asks you to type the client name first."
              }
            ]
          },
          {
            "id": "3.2",
            "title": "The campaign team",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open the “Team” tab. Each row is a “Role”, the “Agent” filling it, its “AI setup” and its “Last quality check”."
                  },
                  {
                    "text": "Press “Change” (shown when you may edit the client), pick another “Agent” and press “Save”. The row is marked “Changed for this client”."
                  },
                  {
                    "text": "On a changed role, press “Use default” and confirm to go back. Press “Chat” to talk to that agent about this client."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Work in progress keeps its agent",
                "body": "A change applies to work that starts afterwards. Anything already started finishes with the agent it began with."
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Client reports",
        "description": "This phase needs the Client reports feature. Sending to a client also needs the Client approval portal and at least one client approver.",
        "goal": "Publish a report and send it to the client.",
        "outcome": "The client has a link to a published report.",
        "steps": [
          {
            "id": "4.1",
            "title": "Create and publish a report",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Client reports”, fill in “New report title”, choose the “Period” (“Monthly” or “Weekly”) and press “Create report”."
                  },
                  {
                    "text": "Press “Compute report” to see a draft with current figures."
                  },
                  {
                    "text": "To publish, press “Generate with review”. This computes a new report, separate from the draft you looked at."
                  },
                  {
                    "text": "If the client’s review policy asks for approval, approve the report in the “Review inbox” in the chat’s side panel. Check its figures first. It is published once approved."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Computing does not publish",
                "body": "A computed draft is only for you to look at. This page has no button that publishes it directly; publishing goes through review."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Publishing refused?",
                "body": "Publishing needs the client to be live, not in preview, and the features “Campaign Studio — orchestration” and “Campaign autonomy policy” turned on. A new client starts in preview."
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Read the figures",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press the line that starts with the word Computed to open a report. The table has “Figure”, “Value” and “Source”. Expand a source to see how the figure was worked out."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "“Not available” is not zero",
                "body": "A figure that could not be read says “Not available”. It is never shown as 0. Reports made here cover ad performance and attribution."
              }
            ]
          },
          {
            "id": "4.3",
            "title": "Send or withdraw",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open a report. If it says “Published”, press “Send to client”. It goes to the active client approvers. Links are shown once."
                  },
                  {
                    "text": "To send it again, press “Send again”; the old links stop working. Use “Copy link” for anyone marked as not emailed."
                  },
                  {
                    "text": "Press “Withdraw” and confirm to take a published report back. The status becomes “Withdrawn”, every client link stops working, and the report cannot be published again. You need permission to manage members."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Send refused?",
                "body": "The report must be published, the client must be active, the approval portal must be on, and the client needs at least one approver to receive it."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-performance",
    "category": "marketing",
    "title": "Campaign Studio: Campaign Performance",
    "description": "Bring ad results into the app by live sync or a CSV export, read the figures honestly, and set up tracking pixels and the product feed.",
    "hero": {
      "title": "Campaign Performance",
      "subtitle": "Get results in, then read spend, conversions and return"
    },
    "goal": "Learn the two ways results arrive (live sync and CSV import), what each figure means, and what to do when a sync does not run.",
    "learningObjectives": [
      "Set up and run a live sync",
      "Import a CSV export safely",
      "Read the figures, including “Not reported”",
      "Fix a sync that does not run",
      "Set up tracking pixels and the product feed"
    ],
    "prerequisites": [
      "The feature “Campaign Connectors & Performance” turned on by a workspace admin",
      "Permission to edit the organization, to import, sync or save settings",
      "For live sync: the ad platform signed in on the Connections page",
      "For the product feed: the feature “E-Commerce” turned on, with active products that have a price and an image"
    ],
    "estimatedMinutes": 15,
    "difficulty": "intermediate",
    "surfaces": [
      "/campaign-performance"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Live sync",
        "description": "Live sync reads results straight from the ad platform. Today it reads Meta and Google; other platforms come in by CSV.",
        "goal": "Read results from a connected ad platform.",
        "outcome": "A sync has run and the page shows figures.",
        "steps": [
          {
            "id": "1.1",
            "title": "Set what to sync",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu and press “Import and sync results” under “Library”. If your menu has no Campaign Studio entry, open Performance under Marketing."
                  },
                  {
                    "text": "With more than one client, set “Organization” first. Everything on the page is for that client."
                  },
                  {
                    "text": "Sign in to the ad platform on the Connections page. This page has no connect button."
                  },
                  {
                    "text": "In “Live sync settings”, choose the “Platform”."
                  },
                  {
                    "text": "Set “Campaigns to sync”: “Campaigns published from here”, or “Every campaign in the ad accounts”."
                  },
                  {
                    "text": "For every campaign in the accounts, fill in “Ad account ids”, separated by commas. An ad account can belong to one client only: one that another client uses is refused."
                  },
                  {
                    "text": "For Meta, optionally list what counts as a conversion in “Conversion action types”. Left empty, purchases, leads and completed registrations count."
                  },
                  {
                    "text": "Press “Save sync settings”. The next sync uses them."
                  }
                ]
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Sync now",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press the Sync button for the platform at the top of the page. It reads “Syncing…” while it works."
                  },
                  {
                    "text": "Read the result line: how many campaigns, how many new rows, how many updated and how many failed."
                  },
                  {
                    "text": "Read the sync status line below the figures for the last successful sync of each platform."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "What one sync reads",
                "body": "A sync reads the 7 days ending yesterday. After a sync, the same organization and platform cannot sync again for 15 minutes."
              }
            ]
          },
          {
            "id": "1.3",
            "title": "Fill in older history",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Backfill history”, enter “Days to backfill”, from 1 to 90."
                  },
                  {
                    "text": "Press “Start backfill”. Each run covers about four weeks."
                  },
                  {
                    "text": "While days remain, the button reads “Continue backfill”. Press it until the page says the backfill has finished."
                  }
                ]
              }
            ]
          },
          {
            "id": "1.4",
            "title": "When a sync does not run",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Cooling down",
                    "desc": "A sync ran in the last 15 minutes. Try again after the time shown."
                  },
                  {
                    "label": "No campaigns to sync",
                    "desc": "Nothing has been published from here with a connected account. Publish ads first, switch to syncing every campaign in the ad accounts, or import a CSV."
                  },
                  {
                    "label": "No ad account set",
                    "desc": "Account sync is on with no ids. Add them under “Live sync settings”."
                  },
                  {
                    "label": "Not connected",
                    "desc": "Sign in to the ad platform on the Connections page, then sync again once the wait is over."
                  },
                  {
                    "label": "Rate limited or failing",
                    "desc": "The platform is limiting requests or the sync failed. Fix the cause and sync again once the wait is over."
                  },
                  {
                    "label": "No Sync button for a platform",
                    "desc": "That platform is not read live on this server. Import a CSV export instead."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "A failed sync also starts the wait",
                "body": "The 15-minute wait starts when a sync is tried, not when it succeeds. After a failure, fix the cause and wait until 15 minutes after that try. Pressing Sync earlier only repeats the cooling-down message."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Import a CSV",
        "goal": "Load an ad platform export without saving bad rows.",
        "outcome": "The export is imported and the figures include it.",
        "steps": [
          {
            "id": "2.1",
            "title": "Check the file first",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Import CSV”."
                  },
                  {
                    "text": "Choose a “File” of up to 1 MB, or paste into “CSV data”."
                  },
                  {
                    "text": "Set the “Export format” to the platform the file came from, or leave “Detect columns automatically”."
                  },
                  {
                    "text": "Set the “Default platform”. A Platform column in the file overrides it."
                  },
                  {
                    "text": "Press “Check file”. Nothing is saved yet."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "What the check tells you",
                "body": "How many rows are new, how many will replace rows already stored, and how many will be skipped, with the reason for each. “Columns read” shows how each column was understood."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Import",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Import”. It is offered only after a check that found rows to save."
                  },
                  {
                    "text": "The dialog closes and the page says how many rows were new, updated and skipped."
                  },
                  {
                    "text": "If you change the file or a setting, check it again; the earlier check is cleared."
                  }
                ]
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Every row needs a readable date; rows with a future date are skipped"
                  },
                  {
                    "label": "Negative or unreadable numbers skip the row"
                  },
                  {
                    "label": "A date such as 03/04 is read as month then day, with a warning"
                  },
                  {
                    "label": "A file over 1 MB must be split into smaller date ranges"
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Read the figures",
        "goal": "Know what each number does and does not say.",
        "outcome": "You can explain the page to a client without overstating it.",
        "steps": [
          {
            "id": "3.1",
            "title": "Totals and the platform table",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read the cards: “Spend”, “Impressions”, “Clicks”, “Conversions”, “Revenue” and “ROAS”."
                  },
                  {
                    "text": "Read “By platform” for spend, clicks, conversions and ROAS per platform, and the line under it for how many records and which dates they cover."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "“Not reported” is not zero",
                "body": "It means no record supplied that figure. Records with no revenue are left out of ROAS; they are not counted as zero. When records use more than one currency, or name none, amounts show without a symbol and are not converted."
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Pixels and the product feed",
        "goal": "Set up the tracking and catalog pieces ad platforms need.",
        "outcome": "A pixel is saved and the feed has an address the platforms can fetch.",
        "steps": [
          {
            "id": "4.1",
            "title": "Tracking pixels",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Tracking pixels”, choose the “Platform” and enter the “Pixel ID”."
                  },
                  {
                    "text": "For Google Ads, also fill in “Google Ads customer id” and “Conversion actions”, one per line. Events without a line are not sent to Google."
                  },
                  {
                    "text": "Press “Save pixel”. It joins the list; no other message appears."
                  },
                  {
                    "text": "Read “Conversion delivery” for how sending went on each platform. When the page shows conversions queued, press “Dispatch to platforms” to send them now."
                  },
                  {
                    "text": "To remove a pixel, press “Delete” and confirm. Tracking for that platform stops at once."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "This section appears once there is data",
                "body": "The cards, the platform table and “Tracking pixels” show after the first records arrive. Sending conversions from the server is verified for Meta; other platforms show “Server-side sending not verified yet”."
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Product feed",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Under “Product feed”, tick “Publish the product feed”."
                  },
                  {
                    "text": "Press “Copy URL” and add that address as a scheduled fetch in the ad platform’s catalog tool."
                  },
                  {
                    "text": "Press “Show what is left out” to see products left out for a missing image, a missing price or an unsupported currency."
                  },
                  {
                    "text": "If the address leaks, press “Replace URL” and confirm. The old address stops working at once, so update it in the ad platform straight away."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Sending changes directly",
                "body": "“Send to Meta” and “Send to Google” push changes without waiting for a fetch. They can be pressed once the feed is published and the catalog id is saved, but until your server operator has verified them they only answer that sending is not verified yet. The feed address is the route that works today."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-intelligence",
    "category": "marketing",
    "title": "Campaign Studio: Campaign Intelligence",
    "description": "Plan a budget from a goal, compare splits, cap spend, move budget with an approved plan, and read forecasts and attribution for what they are.",
    "hero": {
      "title": "Campaign Intelligence",
      "subtitle": "Budget decisions across every campaign, and how sure the numbers are"
    },
    "goal": "Learn each section of the Results view, which actions change something on an ad platform, and which figures are measured, reported, modelled or estimated.",
    "learningObjectives": [
      "Plan a budget from a goal and compare other splits",
      "Set spend caps",
      "Act on advice and move budget with an approved plan",
      "Save a forecast and check it later",
      "Tell measured figures from estimates"
    ],
    "prerequisites": [
      "The feature “Campaign Intelligence” turned on by a workspace admin",
      "Performance records already imported or synced (see “Campaign Studio: Campaign Performance”)",
      "Permission to edit the organization, to save plans and add caps"
    ],
    "estimatedMinutes": 18,
    "difficulty": "advanced",
    "surfaces": [
      "/campaign-intelligence",
      "/campaign-intelligence?view=results"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Plan a budget",
        "description": "Everything in this phase is an estimate from past results. Nothing here is sent to an ad platform.",
        "goal": "Turn a goal into a budget split and test alternatives.",
        "outcome": "A saved plan you can come back to. Only saved forecasts are checked against real results.",
        "steps": [
          {
            "id": "1.1",
            "title": "Plan from a goal",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu and press “Cross-campaign intelligence” under “Library”. If your menu has no Campaign Studio entry, open Intelligence under Marketing. You are on “Results”."
                  },
                  {
                    "text": "Read the date after the words Data through, near the top before you quote any figure."
                  },
                  {
                    "text": "In “Plan a budget from a goal”, fill in “Total budget”, “Target conversions” and “Days” (at least 7)."
                  },
                  {
                    "text": "Press “Plan”."
                  },
                  {
                    "text": "Read the verdict: “Feasible”, “Stretch” or “Not feasible on current data”. Then read the expected conversions, the range, the split per platform and “Weekly pacing”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Hold a platform within bounds",
                "body": "Open “Limits per platform”, set a minimum or maximum, and plan again."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Compare other splits",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Compare other splits”, set “Share to move (%)”, “From” and “To”."
                  },
                  {
                    "text": "Press “Add to comparison”. You can compare up to four splits against “The plan”."
                  },
                  {
                    "text": "The split with the best gain is marked “Most conversions”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Needs two platforms",
                "body": "Comparison appears when the plan covers at least two platforms. Nothing is saved or sent to a platform."
              }
            ]
          },
          {
            "id": "1.3",
            "title": "Save the plan",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Optionally choose a campaign in “Save for campaign”."
                  },
                  {
                    "text": "Press “Save plan”. It appears under “Saved plans and forecasts”."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Control spend",
        "goal": "Put a ceiling on spend and move budget safely.",
        "outcome": "A cap is in place, and you know how a budget move is approved.",
        "steps": [
          {
            "id": "2.1",
            "title": "Spend caps",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Spend caps”, set “Applies to”: “Whole client”, or one campaign."
                  },
                  {
                    "text": "Enter the “Limit” and “Currency”, and set the “Period”."
                  },
                  {
                    "text": "Press “Add cap”."
                  },
                  {
                    "text": "Read the status: “Within cap”, “Near cap”, “Cap reached”, “Spend unreadable” or “Not read yet”."
                  },
                  {
                    "text": "To lower a cap, press “Change limit”, enter the new limit and press “Save”. To delete one, press “Remove” and confirm. Campaigns a cap paused stay paused."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "A cap is not a guarantee",
                "body": "A cap pauses campaigns only when the workflow named Budget Pacing Check + Spend Caps runs on a schedule, and only on ad platforms your server operator has verified for pausing. Ask your workspace admin to confirm both. Until then, also set a spending limit in the ad platform itself."
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "What a cap does and who can loosen it",
                "body": "The check also pauses campaigns when spend cannot be read for about 3 hours: if you see “Spend unreadable”, fix the ad platform sign-in or the ad account ids. While a cap shows “Not read yet”, “Cap reached” or “Spend unreadable”, launches and budget increases it covers are refused. Anyone who can edit may add or lower a cap, but only the organization owner can raise or remove one. Raising a cap never restarts paused campaigns."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Advice per campaign",
            "content": [
              {
                "type": "prose",
                "text": "“Advice per campaign” comes from fixed rules over each campaign’s own results, never from AI. A campaign needs 14 days and 1,000 impressions before a rule can apply."
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read the advice chip: “Scale”, “Reduce”, “Pause”, “Refresh creative”, “Retarget” or “Move budget”, and what it is based on."
                  },
                  {
                    "text": "Follow its link, when one is shown: “Propose a budget change”, “Propose a pause”, “Open Create” or “Open the audience”. A row that is not tied to one campaign has no link."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "The budget recommendation is for reading",
                "body": "“Budget recommendation” shows a suggested shift from the lowest to the highest return. It has no apply button. To act on it, propose a reallocation plan."
              }
            ]
          },
          {
            "id": "2.3",
            "title": "Move budget with a plan",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Advice per campaign”, press “Propose a budget change”. At “Suggested action”, press “Propose a plan”."
                  },
                  {
                    "text": "Or open the link in a budget or spend cap alert. It brings you to this page with the action ready under “Suggested action”; nothing changes until you confirm it."
                  },
                  {
                    "text": "The plan covers the client’s Meta and Google campaigns published from here, not only the campaign you came from."
                  },
                  {
                    "text": "An approver presses “Approve” or “Not now” under “Budget reallocation plans”, or decides in the inbox."
                  },
                  {
                    "text": "Once approved, press “Apply plan”. This changes real daily budgets on the ad platform. The plan shows each change and its “Outcome”."
                  },
                  {
                    "text": "If the plan shows “Partly applied”, read the outcome of each row. Increases are held back after a decrease fails. Propose a new plan for the rest."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Approval comes first",
                "body": "Pressing “Apply plan” before approval is refused. By default the approver is an owner or admin of the client, not the person who proposed the plan; if you are the only owner or admin, you can approve it yourself. A plan expires 7 days after it is proposed, even if it is approved: apply it before then. Budgets in a plan are shown in the smallest currency unit, so 5000 means 50.00 in dollars."
              }
            ]
          },
          {
            "id": "2.4",
            "title": "Pause a campaign",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Advice per campaign”, press “Propose a pause”."
                  },
                  {
                    "text": "At “Suggested action”, press “Pause campaign”."
                  },
                  {
                    "text": "Read the result line. Any campaign counted as failed may still be spending: pause it in the ad platform."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "A pause needs no approval, but may not reach the platform",
                "body": "Unlike a budget move, pausing needs no approval. It works only on ad platforms your server operator has verified for pausing. On any other platform nothing changes there, and the result line counts the campaign as failed."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Forecast and pacing",
        "goal": "See where spend and results are heading.",
        "outcome": "A saved forecast that will be scored against what really happens.",
        "steps": [
          {
            "id": "3.1",
            "title": "Read pacing and the forecast",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Budget pacing”, read the band of each campaign that has a budget on its brief: “On plan”, “Nearing budget” or “Over budget”."
                  },
                  {
                    "text": "In “Forecast”, each campaign shows “Healthy” or a creative-fatigue warning, and a projection."
                  },
                  {
                    "text": "Read “Anomalies” when it appears: it lists results that moved sharply."
                  }
                ]
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Save a forecast and check it",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "At the top of “Forecast”, press “Save forecast”. It saves a 30-day forecast for every campaign listed, scored once that period ends."
                  },
                  {
                    "text": "Later, under “Saved plans and forecasts”, read the actual result and whether it landed “Inside the range” or “Outside the range”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Accuracy needs a track record",
                "body": "An accuracy figure appears once three campaign forecasts with a range have been scored. A campaign with a missing day of results is not scored."
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Attribution and customers",
        "goal": "Read who gets credit for a conversion, and how sure that is.",
        "outcome": "You can say which figures are measured and which are a model.",
        "steps": [
          {
            "id": "4.1",
            "title": "Last click and other models",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read “Attribution (last-click)”: spend, the platform’s own conversions and the conversions measured on your site, per campaign. A “Session last click” column, when shown, is another view of the same site conversions: never add it to them."
                  },
                  {
                    "text": "If “Multi-touch attribution” is shown, choose a “Model”: “Last click”, “First touch”, “Linear”, “Time decay” or “Position-based (40/20/40)”."
                  },
                  {
                    "text": "Press “Make this client's default” to keep the model for this client."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Do not add the two conversion columns",
                "body": "Platform conversions and site conversions overlap, so they are never summed. Multi-touch models are different ways of sharing credit; no model is the true one. Multi-touch is hidden until a workspace admin turns on the feature “Multi-touch attribution”, which is off by default."
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Claims against measurement",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Read “Platform claims vs measured”: what each platform reported beside what your site measured, and the ratio between them."
                  },
                  {
                    "text": "Look for flags such as “Claims with no site conversions”."
                  }
                ]
              }
            ]
          },
          {
            "id": "4.3",
            "title": "Customers over time",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Customers over time”, set “Group customers by” and “Source”."
                  },
                  {
                    "text": "Read “Lifetime value by source”. It is observed from paid orders, not predicted."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Needs the store and enough customers",
                "body": "“Customers over time” reads paid orders, so it needs the feature “E-Commerce”. Averages are shown once a group has at least 20 customers."
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "AdMap is separate",
                "body": "“AdMap”, when shown, is its own section with its own data: which ad led to which landing page, and how many sessions and conversions followed."
              }
            ]
          }
        ]
      },
      {
        "number": 5,
        "title": "How sure is each number",
        "goal": "Never present an estimate as a fact.",
        "outcome": "You know the kind of every figure on the page.",
        "steps": [
          {
            "id": "5.1",
            "title": "Four kinds of figure",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Measured",
                    "desc": "Conversions recorded on your own site, and lifetime value from paid orders."
                  },
                  {
                    "label": "Reported by the platform",
                    "desc": "Spend and the platform’s own conversion counts."
                  },
                  {
                    "label": "Modelled",
                    "desc": "Multi-touch attribution: a rule for sharing credit."
                  },
                  {
                    "label": "Estimated",
                    "desc": "Goal plans, comparisons, forecasts and projected returns. Saved items list their assumptions."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Not enough data yet?",
                "body": "When the page says “Not enough data yet”, import or sync results on Campaign Performance. You can still add spend caps. The goal planner needs conversion history, so it answers “Not feasible on current data” until results arrive. “Ask the Analyst” opens the chat with the Analyst agent for questions in plain language."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.1.0"
  },
  {
    "id": "campaign-studio-tagged-links",
    "category": "marketing",
    "title": "Campaign Studio: Tagged Links",
    "description": "Build links whose visits can be traced to a campaign, set naming rules for them, check existing links, and fix names that do not match a campaign.",
    "hero": {
      "title": "Tagged Links",
      "subtitle": "Consistent link labels, so every visit is counted for the right campaign"
    },
    "goal": "Learn to build a tagged link that follows your rules, set the rules, and use aliases so mislabelled links still count.",
    "learningObjectives": [
      "Build and copy a tagged link",
      "Set naming rules",
      "Check a batch of existing links",
      "Add an alias for a campaign name that does not match"
    ],
    "prerequisites": [
      "The feature “Campaign Intelligence” turned on by a workspace admin",
      "Permission to edit the organization, to save rules and aliases; without it you can still build and check links"
    ],
    "estimatedMinutes": 8,
    "difficulty": "beginner",
    "surfaces": [
      "/campaign-intelligence?view=links"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Build a link",
        "goal": "Make a link that follows your naming rules.",
        "outcome": "A tagged link on your clipboard.",
        "steps": [
          {
            "id": "1.1",
            "title": "Build and copy",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu and press “Cross-campaign intelligence” under “Library”. If your menu has no Campaign Studio entry, open Intelligence under Marketing."
                  },
                  {
                    "text": "Choose the “Tagged links” tab."
                  },
                  {
                    "text": "In “Build a tagged link”, enter the “Destination address”. It must start with https:// or http://."
                  },
                  {
                    "text": "Fill in “Source (utm_source)”, “Medium (utm_medium)” and “Campaign (utm_campaign)”. “Term (utm_term)” and “Content (utm_content)” are optional."
                  },
                  {
                    "text": "For “Campaign (utm_campaign)”, use the exact “UTM campaign” value set on the campaign’s brief. Any other name counts toward no campaign until you add an alias (step 3.1)."
                  },
                  {
                    "text": "Read the result under “Your tagged link”. It is checked as you type and says “Follows your rules” or how many problems it has."
                  },
                  {
                    "text": "Press “Copy tagged link”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Links are not saved",
                "body": "The page builds the link and checks it; it does not keep a list. Paste it where you need it. If the button reads “Copy anyway”, the link breaks a rule: fix it, because an ad whose link breaks a rule is not published. If it reads “Copy without checking”, the check failed: press “Retry” first. Labels already on the address you pasted are kept, and the page lists them; edit the address to change one."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Naming rules",
        "goal": "Decide what a valid link looks like for this client.",
        "outcome": "Rules that every new link is checked against.",
        "steps": [
          {
            "id": "2.1",
            "title": "Set the rules",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Naming rules”, edit “Allowed sources” and “Allowed mediums”. Separate values with commas. Leave a box empty to allow any value."
                  },
                  {
                    "text": "Tick what is mandatory under “Labels every link must have”."
                  },
                  {
                    "text": "Leave “Values must be lowercase” ticked unless you have a reason not to."
                  },
                  {
                    "text": "Press “Save”. It becomes available once you change a rule, and the page then says “Naming rules saved.”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "If someone else changed the rules",
                "body": "The page will not save over a newer version. Press “Discard my edits and load the current rules”, then make your change again."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Check links you already use",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Check existing links”, paste up to 100 links, one per line."
                  },
                  {
                    "text": "Press “Check links” and read which links have problems, and why."
                  },
                  {
                    "text": "After you change the rules, press “Check links” again: the page says when a result is from the old rules."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Aliases",
        "description": "An alias tells the app that a campaign name used on a link means one of your campaigns, so conversions from those links count toward it. It does not change the link or any past visit.",
        "goal": "Count conversions from links whose campaign name does not match.",
        "outcome": "Unmatched names are tied to the right campaign.",
        "steps": [
          {
            "id": "3.1",
            "title": "Add an alias",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Aliases”, press “Add an alias”. When the list “Names on conversions that match no campaign” is shown, you can instead press “Add alias” beside a name in it."
                  },
                  {
                    "text": "Enter “Campaign name on the link” exactly as it appears after utm_campaign= in the link, including capital letters. A campaign’s own name is refused."
                  },
                  {
                    "text": "Choose the campaign in “Count it toward”."
                  },
                  {
                    "text": "Press “Add alias”."
                  },
                  {
                    "text": "Use “Change” to correct an alias later. “Remove” asks you to confirm; its conversions go back to matching no campaign."
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "campaign-studio-playbooks",
    "category": "marketing",
    "title": "Campaign Studio: Playbooks",
    "description": "Publish a campaign method as a numbered version, see which client runs which version, and upgrade clients ring by ring with an approved plan.",
    "hero": {
      "title": "Playbooks",
      "subtitle": "Publish once, upgrade clients in stages, roll back if it goes wrong"
    },
    "goal": "Learn what the Playbooks page does (publishing, rings, planned upgrades, roll back) and which playbook jobs are not on this page.",
    "learningObjectives": [
      "Publish a draft as a new version",
      "Put clients in rollout rings",
      "Preview an upgrade and request approval",
      "Upgrade a ring, move to the next, and roll a client back"
    ],
    "prerequisites": [
      "The features “Campaign playbooks” and “Campaign operations” turned on by a workspace admin (both are off by default); if either is off the page says “Playbooks is not turned on”",
      "An agency admin: other people see a failed load on this page",
      "A playbook with at least one published version (the first version is published through the API, not here), installed for at least one client"
    ],
    "estimatedMinutes": 12,
    "difficulty": "advanced",
    "surfaces": [
      "/campaign-playbooks"
    ],
    "phases": [
      {
        "number": 1,
        "title": "What this page covers",
        "goal": "Know what you can and cannot do here before you start.",
        "outcome": "No time lost looking for a button that does not exist.",
        "steps": [
          {
            "id": "1.1",
            "title": "On this page, and not on it",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "On this page",
                    "desc": "Publishing a draft as a version, setting each client’s ring, planning and requesting an upgrade, upgrading, moving rings and rolling back."
                  },
                  {
                    "label": "Not on this page",
                    "desc": "Writing or editing a draft, installing a playbook for a client, and choosing which values a client may change. Those are done through the API today."
                  },
                  {
                    "label": "Somewhere else",
                    "desc": "Approving an upgrade happens in Chat, on the “Reviews” tab of the side panel, by another agency admin."
                  }
                ]
              },
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open Campaign Studio from the Marketing section of the menu and press “Playbooks” under “Library”. If your menu has no Campaign Studio entry, press Playbooks under Marketing."
                  },
                  {
                    "text": "Choose a playbook in “Playbook”. The first is selected for you."
                  },
                  {
                    "text": "Read “Versions”: each “Version”, when it was “Published” and “What changed”."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Publish a version",
        "goal": "Freeze the current draft as a version.",
        "outcome": "A new version is listed. No client has changed.",
        "steps": [
          {
            "id": "2.1",
            "title": "Review and publish the draft",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Draft”, press “Review draft”."
                  },
                  {
                    "text": "Read “Title”, “What changed”, “Last saved”, “Holds” and “Latest published version”."
                  },
                  {
                    "text": "Check “Version to publish”. The next number is filled in; it must be three numbers, such as 1.2.0, newer than the latest published version."
                  },
                  {
                    "text": "Press “Publish version” and confirm. If it is refused, the number is already published or not newer: type a higher one."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "A published version can never be changed",
                "body": "The draft is frozen as that version. Publishing changes no client: a version reaches clients only through a rollout that someone approves."
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Write what changed first",
                "body": "If the draft does not say what changed, whoever approves a rollout will see an empty note. After publishing, pick the new version yourself in “Upgrade to”; the page does not select it for you."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Rings and upgrades",
        "description": "A ring decides when a client gets an upgrade. Risky changes reach a few clients first.",
        "goal": "Plan an upgrade and get it approved.",
        "outcome": "An upgrade waiting for approval.",
        "steps": [
          {
            "id": "3.1",
            "title": "Put clients in rings",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Clients”, read each client’s “Version” and “State”: “As installed”, “Changed since install” or “Deleted”."
                  },
                  {
                    "text": "Set each client’s ring: “First”, “Early”, “Everyone else” or “Held”. It saves as soon as you choose."
                  },
                  {
                    "text": "Set rings before you request an upgrade. An upgrade keeps the rings it was requested with: changing one later does not move the client in that upgrade."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Held clients are skipped",
                "body": "A client set to “Held” is skipped by every rollout until you move it to another ring. Do not hold a client while an upgrade that includes it waits for approval: the approval then fails and the request is closed."
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Preview the plan",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Plan an upgrade”, choose the version in “Upgrade to”."
                  },
                  {
                    "text": "Leave “Everyone, one ring at a time” ticked, or untick it and tick clients under “Clients to upgrade”."
                  },
                  {
                    "text": "Press “Preview the plan”. If it is greyed out, every client is already on that version or held: choose a newer version in “Upgrade to”."
                  },
                  {
                    "text": "Read each client’s “Readiness”, “Changes” and “Needs attention”."
                  }
                ]
              },
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Ready",
                    "desc": "The upgrade applies cleanly."
                  },
                  {
                    "label": "Changed by the client",
                    "desc": "The client’s copy was edited after install. Upgrading replaces those edits, and asks you first. If “State” says “Deleted”, the copy is gone: the playbook must be installed again and cannot be upgraded."
                  },
                  {
                    "label": "Needs new values",
                    "desc": "The client’s values do not fit the new version. This page has no field to supply new ones, so this client cannot be upgraded here."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "One stuck client blocks its whole ring",
                "body": "A ring moves on only when every client in it is upgraded or rolled back. Before you request approval, set any client that needs new values, or whose copy was deleted, to “Held”, then preview again."
              }
            ]
          },
          {
            "id": "3.3",
            "title": "Request approval",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Press “Request approval”. It is available once a plan is shown; changing the version or the clients clears the plan."
                  },
                  {
                    "text": "The page confirms that it was sent for approval. Another agency admin approves it in Chat, on the “Reviews” tab. If you are the only agency admin, you can approve it yourself."
                  },
                  {
                    "text": "Until then the upgrade shows “Waiting for approval”. If it shows “Declined” or “Closed”, preview and request again."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Run the upgrade",
        "goal": "Upgrade clients ring by ring and undo a bad one.",
        "outcome": "Every ring is upgraded, or the affected clients are rolled back.",
        "steps": [
          {
            "id": "4.1",
            "title": "Upgrade a ring and move on",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In “Upgrades”, on an approved upgrade, press “Upgrade this ring”. Only clients that are ready are upgraded."
                  },
                  {
                    "text": "To upgrade one client, press “Upgrade” on its row. For a client marked “Changed by the client”, confirm with “Replace and upgrade”."
                  },
                  {
                    "text": "When every client in the ring is upgraded or rolled back, press “Move to the next ring”."
                  },
                  {
                    "text": "After the last ring, press “Move to the next ring” once more. The upgrade then shows “Finished”."
                  },
                  {
                    "text": "If you picked the clients yourself, there are no ring buttons: press “Upgrade” on each row. That upgrade stays “Approved” and never shows “Finished”."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Rings wait",
                "body": "By default the first ring must run for 48 hours and the early ring for 72 hours before the next opens. The wait starts from the last upgrade or roll back in the ring, and rings with no clients are skipped. A client in a ring that is not open yet cannot be upgraded. A refusal may call the first ring the canary ring and the wait soaking."
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Stopped upgrades and roll back",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Nothing stops by itself. When you press “Move to the next ring”, the app checks for failed runs of the new version. If it finds any, the upgrade shows “Stopped” and names the clients."
                  },
                  {
                    "text": "Press “Roll back” on an upgraded client to return it to its earlier version."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Roll back has no confirmation",
                "body": "It acts as soon as you press it. The client then shows “Rolled back”."
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.0.0"
  },
  {
    "id": "build-your-first-funnel",
    "category": "marketing",
    "title": "Build Your First Sales Funnel",
    "description": "From a blank workspace to a published, measured, A/B-tested sales funnel — pages, routing, checkout, upsells, analytics, and AI optimization.",
    "hero": {
      "title": "Build Your First Sales Funnel",
      "subtitle": "From zero to a revenue-measured funnel in 10 phases"
    },
    "goal": "This hands-on guide walks you through the full funnel stack: design the pages, assemble and publish the funnel, route visitors, take payment, measure every step, run an experiment, and let the Funnel Architect propose the next improvement.",
    "learningObjectives": [
      "Design and publish funnel pages in the CMS Page Builder",
      "Assemble ordered funnel steps and control the visitor path with routing rules",
      "Publish a funnel to a shareable public URL",
      "Sell through the storefront with affiliate attribution, order bumps, and one-click upsells",
      "Read per-step analytics (views, completions, conversion, revenue)",
      "Run an honest 50/50 challenger experiment on a step",
      "Use the Funnel Architect agent and the optimization chain to improve conversion"
    ],
    "prerequisites": [
      "A workspace where you hold the editor or owner role",
      "Admin access to feature toggles (or ask your administrator)"
    ],
    "estimatedMinutes": 45,
    "difficulty": "beginner",
    "surfaces": [
      "/funnels"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Turn On the Funnel Stack",
        "description": "Funnels ship OFF by default — flip the toggles once per workspace.",
        "goal": "Enable the features this walkthrough uses.",
        "outcome": "Funnels appears in your sidebar; the commerce surfaces are ready for the selling phases.",
        "steps": [
          {
            "id": "1.1",
            "title": "Enable Funnels (and E-Commerce)",
            "run": {
              "chainId": "walkthrough.feature-toggles.list"
            },
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open **Admin → Feature toggles**."
                  },
                  {
                    "text": "Turn on **Funnels** — the multi-step funnel builder this tutorial is about."
                  },
                  {
                    "text": "Turn on **E-Commerce** too if you want the selling phases (6–7); Funnels recommends it but runs without it."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Where things live",
                "body": "Funnels compose surfaces you may already use: pages come from the CMS Page Builder, payments ride Commerce + Stripe, analytics land on the CDP event spine. Nothing in this tutorial creates a second copy of those systems."
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Know the map",
            "content": [
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Funnels",
                    "desc": "Ordered steps, each serving one of your CMS pages"
                  },
                  {
                    "label": "CMS Page Builder",
                    "desc": "Where every step’s page is designed and published"
                  },
                  {
                    "label": "Storefront",
                    "desc": "Public checkout at /store — bumps, refs, one-click upsells"
                  },
                  {
                    "label": "Analytics",
                    "desc": "Per-step views, completions, conversion, and revenue"
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Design Your Pages",
        "description": "A funnel step serves a published CMS page — build three of them.",
        "goal": "Create and publish the landing, offer, and thank-you pages.",
        "outcome": "Three published pages ready to become funnel steps.",
        "steps": [
          {
            "id": "2.1",
            "title": "Create the three pages",
            "run": {
              "chainId": "walkthrough.cms.pages"
            },
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open the **CMS** and create a page called **Landing** — your hook: headline, the promise, one call-to-action."
                  },
                  {
                    "text": "Create **Offer** — the sales pitch: what they get, proof, price, one buy button."
                  },
                  {
                    "text": "Create **Thanks** — the confirmation: what happens next, and (later) your upsell copy."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "One job per page",
                "body": "Every funnel step should have exactly one call-to-action. If a page tries to do two things, split it into two steps — steps are cheap, confused visitors are not."
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Publish each page",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open each page and hit **Publish**. Publishing is the serving gate: a funnel can reference a draft page, but the public step 404s until the page is published."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Honest serving",
                "body": "If you later unpublish a step’s page, that step becomes unavailable to the public (a clean 404) — the funnel never leaks draft content."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Assemble the Funnel",
        "description": "Order the pages into a path.",
        "goal": "Create the funnel and bind each step to a page.",
        "outcome": "A draft funnel: Landing → Offer → Thanks.",
        "steps": [
          {
            "id": "3.1",
            "title": "Create the funnel",
            "run": {
              "chainId": "walkthrough.funnels.list"
            },
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open **Funnels** in the sidebar, pick your workspace, name it (e.g. **Summer Launch**), and hit **Create funnel**."
                  },
                  {
                    "text": "The URL slug is derived from the name (summer-launch) — it becomes the public path, and it locks while the funnel is published."
                  }
                ]
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Add and order the steps",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In the funnel editor, **Add step** three times: a **Landing** step → your Landing page, a **Sales** step → Offer, a **Thank you** step → Thanks."
                  },
                  {
                    "text": "Use the up/down arrows to reorder; **Save steps** when the path reads top-to-bottom."
                  },
                  {
                    "text": "The **Edit page** link on any step deep-links straight into the Page Builder — content edits never leave the funnel context."
                  }
                ]
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Three steps, in order"
                  },
                  {
                    "label": "Every step bound to a published page"
                  },
                  {
                    "label": "Steps saved"
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Publish and Share",
        "description": "Make it live and hand out the entry URL.",
        "goal": "Publish the funnel and open the public entry.",
        "outcome": "A live funnel any visitor can walk.",
        "steps": [
          {
            "id": "4.1",
            "title": "Publish the funnel",
            "run": {
              "chainId": "walkthrough.publishing.settings"
            },
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Hit **Publish** on the funnel. Publishing validates the path: at least one step, and every step’s page must still exist — a broken path fails loudly here, never silently in front of a visitor."
                  },
                  {
                    "text": "The editor now shows the **public entry URL** — open it: your Landing page serves, wrapped with the funnel’s step position."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Visitor privacy",
                "body": "Funnel analytics only track visitors who carry a consented visitor key (the same consent gate as the analytics beacon). Anonymous visitors walk the funnel untracked — by design."
              }
            ]
          },
          {
            "id": "4.2",
            "title": "Optional: your own domain",
            "content": [
              {
                "type": "prose",
                "text": "With the Custom domains feature, a funnel can serve on your own hostname (pages.your-brand.com): register the hostname, prove ownership with a DNS TXT record, and your operator attaches the TLS certificate at the load balancer. The domain is pinned to your workspace’s public content only — fail-closed."
              }
            ]
          }
        ]
      },
      {
        "number": 5,
        "title": "Route Your Visitors",
        "description": "The path is sequential by default — rules make it conditional.",
        "goal": "Understand sequential flow and add an outcome rule.",
        "outcome": "Declined offers skip straight to the thank-you page.",
        "steps": [
          {
            "id": "5.1",
            "title": "How routing works",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "With no rules, completing step N serves step N+1 — and past the last step the funnel reports **complete**."
                  },
                  {
                    "text": "A step can carry **routing rules**: the first rule whose conditions match decides the next step. Conditions today: the reported **outcome** (accepted / declined) and **UTM parameters** on the visitor’s link."
                  }
                ]
              }
            ]
          },
          {
            "id": "5.2",
            "title": "Add a declined-skips-ahead rule",
            "content": [
              {
                "type": "prose",
                "text": "Routing rules are authored through the API (or by the Funnel Architect agent) in this release — the visual rule editor is on the roadmap. To send a declined offer straight to the thank-you step, update the Sales step with:"
              },
              {
                "type": "code",
                "language": "json",
                "code": "{\n  \"steps\": [\n    { \"stepId\": \"landing\", \"kind\": \"landing\", \"pageId\": \"<landing-page-id>\" },\n    { \"stepId\": \"offer\", \"kind\": \"sales\", \"pageId\": \"<offer-page-id>\",\n      \"routing\": [ { \"when\": { \"outcome\": \"declined\" }, \"goto\": \"thanks\" } ] },\n    { \"stepId\": \"thanks\", \"kind\": \"thankyou\", \"pageId\": \"<thanks-page-id>\" }\n  ]\n}"
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Timers belong to journeys",
                "body": "Funnel rules decide per-visitor, per-click. Anything time-based — abandonment nudges, follow-up sequences — belongs to Campaign Journeys, which can trigger off the funnel’s own events."
              }
            ]
          }
        ]
      },
      {
        "number": 6,
        "title": "Add Commerce",
        "description": "Turn the offer into revenue.",
        "goal": "Create the product and sell it through the public storefront.",
        "outcome": "Orders carry your funnel’s fingerprint, so revenue shows up per step.",
        "steps": [
          {
            "id": "6.1",
            "title": "Create the product",
            "run": {
              "chainId": "walkthrough.commerce.catalog"
            },
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "In **E-Commerce**, create the product your Offer page sells (name, price, currency). Digital products need no inventory."
                  },
                  {
                    "text": "Point your Offer page’s buy button at the public storefront (/store/<your-workspace>) or embed a product grid section from the Page Builder."
                  }
                ]
              }
            ]
          },
          {
            "id": "6.2",
            "title": "Attribution: the funnel stamp and affiliate refs",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "A checkout that carries the funnel stamp (funnelId + stepId) ties the order to your funnel — that’s how the analytics phase shows **revenue per step**."
                  },
                  {
                    "text": "Affiliate links: create an affiliate with a code in E-Commerce, share links carrying **ref=CODE** — a real code attributes the order and accrues commission at payment; junk codes are silently ignored."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Order bumps",
                "body": "The checkout accepts bump add-ons priced into the SAME single charge, with honest line-item provenance. Bump offers on the checkout page come from your Recommendations placements."
              }
            ]
          }
        ]
      },
      {
        "number": 7,
        "title": "One-Click Upsells",
        "description": "The post-purchase moment is your highest-intent traffic.",
        "goal": "Understand the consent-first one-click chain.",
        "outcome": "You know exactly what to enable — and what stays a human decision.",
        "steps": [
          {
            "id": "7.1",
            "title": "How the chain works",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "At checkout, a buyer can **explicitly consent** (an unticked checkbox) to save their payment method for one-click offers."
                  },
                  {
                    "text": "After payment, your Thanks/upsell step can offer one more product — an accept charges the saved method **without re-entering card details**, creating a child order linked to the original."
                  },
                  {
                    "text": "A declined card routes to your downsell; a bank challenge (SCA) falls back to a normal confirm — the chain never silently drops a sale."
                  }
                ]
              }
            ]
          },
          {
            "id": "7.2",
            "title": "The operator gate",
            "content": [
              {
                "type": "callout",
                "variant": "warning",
                "title": "Money movement is opt-in",
                "body": "One-click charging ships DISABLED. Your operator enables it (OPENWOP_COMMERCE_OFFSESSION_ENABLED) only after the compliance review for your markets — until then the consent checkbox and chain endpoints exist but no off-session charge is ever made."
              }
            ]
          }
        ]
      },
      {
        "number": 8,
        "title": "Measure Every Step",
        "description": "The funnel is only as good as its weakest step.",
        "goal": "Read the per-step analytics honestly.",
        "outcome": "You can name your weakest step with numbers, not vibes.",
        "steps": [
          {
            "id": "8.1",
            "title": "The analytics table",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open your funnel and find **Analytics**: per step you get **Views**, **Completions**, **Conversion**, **Orders**, and **Revenue**."
                  },
                  {
                    "text": "Rollups rebuild on a schedule; **Rebuild now** forces a fresh recompute after a test session."
                  }
                ]
              },
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "Views",
                    "desc": "Consented visitors who saw the step"
                  },
                  {
                    "label": "Completions",
                    "desc": "Visitors who advanced past it"
                  },
                  {
                    "label": "Conversion",
                    "desc": "Completions ÷ views — the number to fix"
                  },
                  {
                    "label": "Revenue",
                    "desc": "Paid orders stamped to the step (refunds subtract)"
                  }
                ]
              }
            ]
          },
          {
            "id": "8.2",
            "title": "Trust the numbers",
            "content": [
              {
                "type": "callout",
                "variant": "info",
                "title": "Honest by construction",
                "body": "Analytics derive from the event spine and stamped orders on every rebuild — canceled orders drop out, refunds subtract, deleted funnels sweep their history. The table also states its event window, so very old traffic aging out is disclosed, never hidden."
              }
            ]
          }
        ]
      },
      {
        "number": 9,
        "title": "Experiment",
        "description": "Opinions argue; splits decide.",
        "goal": "Run a 50/50 challenger against your weakest step.",
        "outcome": "A running experiment with verdicts you can trust.",
        "steps": [
          {
            "id": "9.1",
            "title": "Start the split",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Build a **challenger page** in the Page Builder (change ONE thing — the headline, the price framing) and publish it."
                  },
                  {
                    "text": "In the funnel’s **Step experiments** panel, pick the weak step, pick the challenger, and **Start 50/50 split**."
                  },
                  {
                    "text": "Consented visitors are assigned stickily — the same visitor always sees the same variant; anonymous visitors see the original."
                  }
                ]
              }
            ]
          },
          {
            "id": "9.2",
            "title": "Read the verdict honestly",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Results show per-variant visitors, completions, and conversion, plus a significance verdict (95%)."
                  },
                  {
                    "text": "Below 30 visitors per variant the verdict honestly reads **needs more visitors** — never over-read a small sample."
                  },
                  {
                    "text": "**Stop** the experiment when significance lands; if the challenger won, make its page the step’s page."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "One variable at a time",
                "body": "A challenger that changes five things tells you nothing when it wins. Change one element per split; run the next split for the next element."
              }
            ]
          }
        ]
      },
      {
        "number": 10,
        "title": "Optimize with AI",
        "description": "The Funnel Architect reads your numbers and proposes the next move.",
        "goal": "Get a grounded optimization proposal.",
        "outcome": "A prioritized, evidence-based next experiment — proposed by AI, decided by you.",
        "steps": [
          {
            "id": "10.1",
            "title": "Ask the Funnel Architect",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open the chat and talk to the **Funnel Architect** agent: it can list your funnels, read per-step stats, draft new funnels, and propose step changes."
                  },
                  {
                    "text": "Or run the **Funnel Step Optimization Proposal** workflow chain against your funnel — it reads the definition + stats and returns the weakest step, concrete page changes to test, and the exact experiment to start."
                  }
                ]
              }
            ]
          },
          {
            "id": "10.2",
            "title": "You stay in charge",
            "content": [
              {
                "type": "callout",
                "variant": "info",
                "title": "Agents propose, humans dispose",
                "body": "Everything the AI authors stays a DRAFT: it cannot publish a funnel, start or stop an experiment, or touch pricing. The proposal chain is read-only by construction. Publishing to the public web is always a human clicking a button."
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Funnel published and shared"
                  },
                  {
                    "label": "Revenue attributed per step"
                  },
                  {
                    "label": "First experiment running"
                  },
                  {
                    "label": "First AI proposal reviewed"
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.5.0"
  },
  {
    "id": "open-your-storefront",
    "category": "commerce",
    "title": "Open Your Storefront",
    "description": "Create products, share your public store, take a real order, apply promotions, and handle a refund — the commerce loop end to end.",
    "hero": {
      "title": "Open Your Storefront",
      "subtitle": "From first product to first refund"
    },
    "goal": "Walk the whole commerce loop: catalog → public storefront → order → promotion → refund → the one-read revenue summary.",
    "learningObjectives": [
      "Create products with prices, variants, and inventory",
      "Share the public storefront and take a guest order",
      "Stack a promotion on top of your prices",
      "Mark orders paid, fulfil them, and issue a refund",
      "Read the revenue summary"
    ],
    "prerequisites": [
      "The E-Commerce feature enabled (Admin → Feature toggles)",
      "Optional: a Stripe key for live card capture"
    ],
    "estimatedMinutes": 25,
    "difficulty": "beginner",
    "surfaces": [
      "/commerce",
      "/promotions"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Build the Catalog",
        "goal": "Products with honest prices and stock.",
        "outcome": "A sellable catalog.",
        "steps": [
          {
            "id": "1.1",
            "title": "Create products",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open **E-Commerce** and create a product: type (physical / digital / service), name, price, currency."
                  },
                  {
                    "text": "Physical products carry **inventory** — orders reserve stock at creation and release it if payment never lands."
                  },
                  {
                    "text": "Variants (size, color) carry their own SKU and optional price."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Open the Public Store",
        "goal": "A shareable storefront.",
        "outcome": "Guests can browse and buy.",
        "steps": [
          {
            "id": "2.1",
            "title": "The storefront link",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Your workspace’s public storefront lives at **/store/<workspace>** — share it, or link your funnel’s offer page straight to it."
                  },
                  {
                    "text": "Guest checkout creates the order and a CRM contact from the buyer’s email (deduped)."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Keyless is honest",
                "body": "Without a Stripe key the checkout runs in demo mode: the order exists, honestly unpaid. With a key, buyers get a real hosted card checkout and the webhook flips the order paid."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Promote",
        "goal": "A rule-based discount on top of your prices.",
        "outcome": "A live promotion that applies itself at checkout.",
        "steps": [
          {
            "id": "3.1",
            "title": "Create a promotion",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open **Promotions** and create one — a cart threshold (“10% over $110”), a product discount, or a budget-capped loss-leader."
                  },
                  {
                    "text": "Promotions compute a discount **on top of** resolved prices at checkout and snapshot onto the order — refunds and reports stay explainable."
                  }
                ]
              }
            ]
          }
        ]
      },
      {
        "number": 4,
        "title": "Orders, Fulfilment, Refunds",
        "goal": "Run the order lifecycle.",
        "outcome": "A paid, fulfilled, partially-refunded order — all auditable.",
        "steps": [
          {
            "id": "4.1",
            "title": "The order lifecycle",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Orders move **pending → paid → fulfilled**; cancelling a pending order releases its stock."
                  },
                  {
                    "text": "With Stripe configured, refunds are REAL — full or partial; the order tracks the cumulative refunded amount."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Money verification",
                "body": "A payment only flips an order paid after the amount and currency verify against the order — a mismatched webhook is rejected loudly, never silently accepted."
              }
            ]
          }
        ]
      },
      {
        "number": 5,
        "title": "Read the Numbers",
        "goal": "One read for the whole picture.",
        "outcome": "You know your GMV, AOV, and top products.",
        "steps": [
          {
            "id": "5.1",
            "title": "The revenue summary",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "The commerce **reports summary** gives GMV, average order value, top products, coupon usage, and low-stock warnings in one read."
                  },
                  {
                    "text": "Selling through a funnel? Per-step revenue lands in the funnel’s own analytics too (the Build Your First Sales Funnel tutorial, phase 8)."
                  }
                ]
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Product created"
                  },
                  {
                    "label": "Storefront order placed"
                  },
                  {
                    "label": "Promotion applied"
                  },
                  {
                    "label": "Refund issued"
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.6.0"
  },
  {
    "id": "model-your-first-part",
    "category": "build",
    "title": "Model Your First Part",
    "description": "Create a CAD model, size a solid precisely, learn the orbit view, and finish with materials, a dimension, and the AI modeler.",
    "hero": {
      "title": "Model Your First Part",
      "subtitle": "From an empty canvas to a dimensioned, material-real solid"
    },
    "goal": "Learn the CAD editor end to end: solids and precise properties, 3D navigation with the view cube, the closed material catalog, dimensioning with tolerances, and the in-editor CAD Modeler.",
    "learningObjectives": [
      "Create a CAD model and add solids",
      "Set exact dimensions in the property panel",
      "Navigate in 3D with the orbit view and the view cube",
      "Apply a library material and annotate a dimension",
      "Drive a change with the CAD Modeler and undo it"
    ],
    "prerequisites": [
      "The CAD feature enabled",
      "An AI provider connected (BYOK or managed) — the CAD Modeler creates the model you edit"
    ],
    "estimatedMinutes": 15,
    "difficulty": "beginner",
    "surfaces": ["/cad"],
    "phases": [
      {
        "number": 1,
        "title": "Solids and the 3D view",
        "goal": "Create a model, size a solid exactly, and learn to look at it from every side.",
        "outcome": "A box with real dimensions you can inspect from any angle.",
        "steps": [
          {
            "id": "1.1",
            "title": "Create a model",
            "content": [
              { "type": "instructions", "items": [
                { "text": "Open the chat and ask the CAD Modeler for a starting shape — for example “model a 40×30×20mm bracket”." },
                { "text": "It renders a real model and answers with a card; press “Open in editor” on that card to land in the CAD editor." },
                { "text": "Name the model in the toolbar (something like “Bracket” beats “Untitled model” later)." }
              ] },
              { "type": "callout", "variant": "info", "title": "There is no CAD list — and that is deliberate", "body": "The CAD editor is deep-link only: you reach a model from the chat card that made it, or from a link someone shares. There is no CAD entry in the sidebar to hunt for. A CAD model is a canvas document — the solid list on the left, the property panel on the right, the live preview in the centre — and everything you change is undoable from the toolbar history." }
            ]
          },
          {
            "id": "1.2",
            "title": "Size the box precisely",
            "content": [
              { "type": "instructions", "items": [
                { "text": "Select the box in the solid list." },
                { "text": "In the property panel, set Width, Height, and Depth to exact values — the preview updates as you type." },
                { "text": "Set the model’s Units in the document properties (mm, cm, m, or in) so the numbers mean what you intend." }
              ] }
            ]
          },
          {
            "id": "1.3",
            "title": "Orbit, and the view cube",
            "content": [
              { "type": "instructions", "items": [
                { "text": "Switch to the 3D view and drag to orbit — or focus the view and use the arrow keys." },
                { "text": "Use the view cube in the corner: click a face to snap Front, Top, or Right; the arrows step 90°; the home button returns to the ¾ view." }
              ] },
              { "type": "callout", "variant": "info", "title": "The cube never lies", "body": "The view cube is drawn with the same rotation as the model, so it always shows the true orientation — if the cube says Top, you are looking at the top." }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Materials, dimensions, and the AI modeler",
        "goal": "Make the part real: a material, an annotated dimension, and an AI-driven change you can undo.",
        "outcome": "A material-real, dimensioned part — and you have seen the CAD Modeler edit it live.",
        "steps": [
          {
            "id": "2.1",
            "title": "Apply a material",
            "content": [
              { "type": "instructions", "items": [
                { "text": "With the box selected, open Material in the property panel and pick from the catalog — the swatch shows the colour before you commit." },
                { "text": "Fine-tune Metallic and Roughness (0–1) and watch the shading change in the 3D view." }
              ] }
            ]
          },
          {
            "id": "2.2",
            "title": "Annotate a dimension",
            "content": [
              { "type": "instructions", "items": [
                { "text": "Add a linear dimension from the Dimensions collection and point it at your box." },
                { "text": "Pick the Axis (it is required — the editor won’t offer an empty choice) and, if you need one, a tolerance: symmetric asks for one value, asymmetric and limit for two." }
              ] },
              { "type": "callout", "variant": "info", "title": "Values are derived", "body": "Dimension values are measured from the model — annotate the geometry and the number stays true when the geometry changes." }
            ]
          },
          {
            "id": "2.3",
            "title": "Ask the CAD Modeler",
            "content": [
              { "type": "instructions", "items": [
                { "text": "Press “Ask the CAD Modeler” in the toolbar and try an example prompt — the assistant reads THIS model first, then renders validated parametric solids into it." },
                { "text": "Watch the change land in the live view. Not what you wanted? Undo reverts it like any other edit." }
              ] },
              { "type": "callout", "variant": "info", "title": "One chat, everywhere", "body": "The drawer is the same chat that powers every AI feature here — same provider key, same history, same interrupts — scoped to the CAD Modeler agent." }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.1.0"
  },
  {
    "id": "set-up-claude-code",
    "category": "build",
    "title": "Set Up Claude Code",
    "description": "Pair the Claude Code on your own machine with this workspace, then use it from a chat tab, let it work with your to-dos, and answer its permission prompts from your inbox.",
    "hero": {
      "title": "Set Up Claude Code",
      "subtitle": "Your own Claude Code, one tab away from your workspace"
    },
    "goal": "Connect your own Claude Code to this workspace with the companion app, and learn what it can do here: a terminal tab, workspace tools, and inbox approvals.",
    "learningObjectives": [
      "Pair your machine with a one-time code",
      "Run the companion in the folder you want Claude Code to work in",
      "Open Claude Code as a tab in the chat",
      "Let Claude Code read and add to-dos",
      "Answer Claude Code permission prompts from your inbox"
    ],
    "prerequisites": [
      "Node.js 22 or newer",
      "Claude Code installed and signed in on your machine",
      "The Claude Code feature enabled for you by your admin"
    ],
    "estimatedMinutes": 10,
    "difficulty": "intermediate",
    "surfaces": [
      "/claude-code",
      "/claude-code/pair"
    ],
    "phases": [
      {
        "number": 1,
        "title": "Pair your machine",
        "goal": "Give your machine a device key for this workspace.",
        "outcome": "Your machine is listed as an active device on the Claude Code page.",
        "steps": [
          {
            "id": "1.1",
            "title": "Check what you need",
            "content": [
              {
                "type": "prose",
                "text": "Claude Code keeps running on your own machine, signed in the way you already sign it in. A small companion app connects your machine out to this workspace. It never opens a port, and your Claude credential never leaves your machine."
              },
              {
                "type": "checklist",
                "items": [
                  {
                    "label": "Node.js 22 or newer (node --version)"
                  },
                  {
                    "label": "Claude Code installed and signed in (an Anthropic API key, Bedrock or Vertex is the supported sign-in)"
                  },
                  {
                    "label": "On Linux only: a build toolchain (build-essential and python3)"
                  }
                ]
              }
            ]
          },
          {
            "id": "1.2",
            "title": "Start pairing",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open the Claude Code page and copy the pairing command. It is already filled in for this app."
                  },
                  {
                    "text": "Run it in a terminal on your machine. It prints an eight-character code and a link."
                  }
                ]
              },
              {
                "type": "code",
                "language": "bash",
                "code": "npx @openwop/agent-host pair --host https://your-app.example.com"
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Use the command from the Claude Code page",
                "body": "The line above shows the shape of the command. The Claude Code page gives the exact one for this app, including any extra address it needs, so copy it from there."
              }
            ]
          },
          {
            "id": "1.3",
            "title": "Approve the device",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open the link while signed in, and type the code yourself."
                  },
                  {
                    "text": "Check the device name, where the request started, and which workspace it joins."
                  },
                  {
                    "text": "Read Before you approve, tick the box, and choose Approve device. Your terminal finishes on its own."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "warning",
                "title": "Never approve a code you did not start",
                "body": "A genuine pairing link never contains the code. If someone sends you a link with a code already filled in, deny it: they are trying to get into your workspace."
              }
            ]
          }
        ]
      },
      {
        "number": 2,
        "title": "Use Claude Code from the chat",
        "goal": "Run the companion and open Claude Code in a chat tab.",
        "outcome": "Claude Code answers in a tab inside the chat, working in the folder you chose.",
        "steps": [
          {
            "id": "2.1",
            "title": "Run the companion",
            "content": [
              {
                "type": "prose",
                "text": "Start the companion in the folder you want Claude Code to work in, and keep it running. Sessions start in that folder and nowhere else, and the folder must already exist."
              },
              {
                "type": "code",
                "language": "bash",
                "code": "npx @openwop/agent-host run --root ~/code/my-project"
              }
            ]
          },
          {
            "id": "2.2",
            "title": "Open a Claude Code tab",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Open the Chat, choose New tab, then Claude Code."
                  },
                  {
                    "text": "Pick your device and choose Start Claude Code."
                  },
                  {
                    "text": "Use it exactly as you would in your own terminal."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "Leaving is harmless",
                "body": "Claude Code keeps running on your machine when you leave the chat or the tab disconnects. Come back, or choose Reconnect, and the tab catches up. Closing the tab with its X stops that session."
              }
            ]
          }
        ]
      },
      {
        "number": 3,
        "title": "Connect it to your work",
        "goal": "Let Claude Code use your workspace, and answer its prompts from anywhere.",
        "outcome": "Claude Code can see your to-dos, and its permission prompts reach your inbox.",
        "steps": [
          {
            "id": "3.1",
            "title": "Workspace tools",
            "content": [
              {
                "type": "prose",
                "text": "Sessions started from the app are already connected to your workspace. Try asking Claude Code what is on your to-do list, or to add a to-do for later."
              },
              {
                "type": "feature-grid",
                "items": [
                  {
                    "label": "claude-code-my-todos",
                    "desc": "Lists the to-dos on your board"
                  },
                  {
                    "label": "claude-code-add-todo",
                    "desc": "Adds a to-do to your board"
                  },
                  {
                    "label": "claude-code-schema-lookup",
                    "desc": "Looks up a workflow, node or envelope schema"
                  }
                ]
              }
            ]
          },
          {
            "id": "3.2",
            "title": "Approve prompts from your inbox",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "Before starting a session, tick Approve permission prompts from anywhere."
                  },
                  {
                    "text": "When Claude Code asks to use a tool, an Allow or Deny card appears in your Inbox. The first answer wins, the card or the terminal."
                  }
                ]
              },
              {
                "type": "callout",
                "variant": "tip",
                "title": "No card? Check the mode",
                "body": "A card only appears when Claude Code would ask you. In auto mode it does not ask, and it never asks before read-only commands such as ls. Press Shift+Tab until auto mode is off, then ask for something that changes a file."
              },
              {
                "type": "callout",
                "variant": "info",
                "title": "Only you can answer",
                "body": "These cards are yours alone. Nobody else in the workspace can answer them, and a device key cannot approve its own prompts. If nobody answers within five minutes, the terminal asks you instead."
              }
            ]
          },
          {
            "id": "3.3",
            "title": "Manage your devices",
            "content": [
              {
                "type": "instructions",
                "items": [
                  {
                    "text": "The Claude Code page lists your devices, their status, and when each was last used."
                  },
                  {
                    "text": "Choose Revoke to cut a device off on its next request. Every pairing from the same machine has the same name, so check Paired and Last used to revoke the right one."
                  },
                  {
                    "text": "On the machine itself, run npx @openwop/agent-host unpair to forget the pairing there."
                  }
                ]
              }
            ]
          }
        ]
      }
    ],
    "seedVersion": "1.1.0"
  }
];
