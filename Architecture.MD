# Drone Security Analyst Agent — Final System Architecture & Setup

> **Status:** Locked Specification (Fully Aligned — Ready to Build)  
> **Target Stack:** Next.js (App Router, TypeScript) · Vercel AI SDK + AWS Bedrock (`@ai-sdk/amazon-bedrock`) · Supabase Postgres + Drizzle ORM · Deployed on Vercel  
> **Reference Inputs:** [Assignment.MD](./Assignment.MD) · [Decision.md](./Decision.md)

---

## 1. Product Goal & System Boundary

### Value to the Property Owner
Docked autonomous drones replace passive CCTV and noisy pixel-motion triggers with **active, contextual aerial intelligence**. Sitting **downstream of FlytBase OS** (which already handles dock scheduling, dispatch, and flight execution), our **Drone Security Analyst Agent** receives incoming drone video footage and standalone telemetry to:
1. Build a searchable, frame-by-frame visual index of every vehicle, person, and event across daily patrols.
2. Detect *behavioral* and *temporal* threats across an entire clip (e.g., midnight loitering, repeat vehicle visits, unforeseen safety hazards).
3. Produce both full operational traceability (**System Logs**) and clean, owner-ready **Curated Property Logs**, security alerts with actionable recommendations, 1-sentence clip summaries, and conversational Q&A backed by visual frame citations.

### Core Requirements Covered
- **Clean Keyframe Selection:** Filter moving/shaking drone footage down to sharp keyframes (~1 FPS effective rate) before calling the VLM.
- **Scoped Scenario Telemetry + Site Plan:** A scenario is just `clip + video + zone + start time`; per-frame time, GPS and altitude are derived from the zone on a single demo site plan (`src/lib/site/site-plan.ts`), so anyone can author scenarios or upload clips.
- **Two-Stage Agentic Analysis + Full-Clip Context:** Preserve narrative and entity dwell across an entire clip (isolated between clips), cross-checking detections against policy rules and long-term Postgres memory.
- **Dual Logs, Queryable Frame Index & Side Chat Panel:** Separate raw system reasoning logs from curated property logs, index every frame in Supabase Postgres, and support both instant search and tool-calling Q&A.

---

## 2. Locked Tech Stack & Agentic Runtime

| Layer | Locked Choice | Why This Choice |
| :--- | :--- | :--- |
| **System Boundary** | **Downstream Footage & Telemetry Analyst** | Assumes FlytBase OS upstream handles dock scheduling/dispatch; no redundant flight-dispatch gateway in our UI. |
| **App & Hosting** | **Next.js (App Router, TypeScript)** + **Tailwind CSS** on **Vercel** | Single full-stack deployment; live URL for evaluation; native streaming Route Handlers. |
| **Agentic Framework** | **Vercel AI SDK (`ai` + `@ai-sdk/amazon-bedrock`)** | Lightweight TypeScript orchestration (`zod` structured outputs, multi-step `streamText` tool calling, SSE streaming)—zero LangChain cold-start overhead. |
| **Stage 1: Vision Observer** | `global.anthropic.claude-haiku-5-5` | Latest 5.5 fast multimodal model (\$0.10/1M in, \$0.50/1M out, 1M context); beats Nova 2 Lite & Llama 4 Scout on cost while giving strict JSON vision accuracy. |
| **Stage 2: Policy Analyst** | `global.anthropic.claude-sonnet-5-5` *(or `global.anthropic.claude-haiku-5-5`)* | **Conditional text-only reasoning** triggered on activity; evaluates policy rules against telemetry, dwell, and DB history (\$2/\$10 per 1M). |
| **Stage 3: Summarizer & Chat** | `global.anthropic.claude-sonnet-5-5` | Generates crisp 1-sentence clip summaries and runs multi-step DB tool calls in the Side Chat Panel. |
| **Database & Thumbnails** | **Supabase Postgres** + **Drizzle ORM** (`DATABASE_URL` only) | Uses existing Supabase project without Storage bucket/CORS overhead; stores structured tables plus compressed `~20KB` JPEG thumbnails inline in `frame_index`. |
| **Demo Clips** | **Recorded aerial clips** + **Custom Upload** | `ford-lunch.mp4`, `ford-night.mp4`, `midnight-loitering.mp4` (see §10), each with a 5-field `*.scenario.json`. Uploads pick a zone on the site plan plus a date/time. |
| **Testing** | **Vitest** | Unit & integration tests for frame selector, context manager, policy evaluation, and index queries. |

---

## 3. End-to-End Pipeline Architecture

```mermaid
flowchart LR
    subgraph Client ["Browser Mission Control (Next.js)"]
        Controls["3 Sim Buttons + Upload Clip\n(Ford F150 · Loitering · Reset)"]
        Selector["Canvas Frame Selector\n(3-cand/sec Sharpness + Heartbeat)"]
        Telemetry["Scenario: zone + start time\n(telemetry derived from site plan)"]
        Timeline["Property Timeline & Frame Grid"]
        LogsUI["Dual Log Views\n(System Logs + Curated Logs)"]
        SideChat["Side Chat Panel\n(Instant Search + Tool-Calling Q&A)"]
    end

    subgraph Server ["Vercel Serverless API (Next.js Route Handlers)"]
        AnalyzeAPI["POST /api/missions/analyze-frame (SSE)"]
        Observer["Stage 1: Vision Observer (Claude Haiku 5.5)\nCurrent + Previous Frame + Telemetry + Track Table"]
        Identity["Identity: in-clip tracker (code)\n+ cross-patrol re-ID (Sonnet, images)"]
        Analyst["Stage 2: Policy Analyst LLM (Claude Sonnet 5.5)\nRuns on Activity -> Evaluates Rules + Day Memory"]
        Summarizer["Stage 3: Clip Summarizer\n1-Sentence Summary + Curated Log"]
        SearchAPI["GET /api/frames (<100ms Direct SQL Filter)"]
        ChatAPI["POST /api/chat (Tool-Calling Q&A)"]
    end

    subgraph DB ["Supabase Postgres (Drizzle ORM)"]
        Missions[("missions")]
        Frames[("frame_index + ~20KB thumbnails")]
        Entities[("entity_sightings")]
        Alerts[("alerts")]
        Curated[("curated_logs")]
        SysLogs[("system_logs")]
    end

    Controls --> Selector & Telemetry
    Selector & Telemetry -->|Sharp Frame + offsetSec| AnalyzeAPI
    AnalyzeAPI --> Observer --> Identity
    Identity -->|hasActivity / tracked entity| Analyst --> Frames & Entities & Alerts & SysLogs
    Identity -->|Empty clear frame| Frames & SysLogs
    AnalyzeAPI -->|SSE: Logs, Frames, Alerts, Context| LogsUI & Timeline
    AnalyzeAPI -->|Clip End| Summarizer --> Missions & Curated
    SideChat -->|Keyword Filter| SearchAPI --> Frames
    SideChat -->|Follow-up Question| ChatAPI -->|Tools: get_day_memory, search_frames, correlate_entity, get_alerts, get_missions_and_logs| DB
    ChatAPI -->|Answer + Cited Frame IDs| SideChat & Timeline
```

---

## 4. Frame Selection, Site Plan & Scenario Telemetry

### 4.1 Clean Frame Selection Logic (For Moving Drone Footage)
Drone footage drifts and suffers wind/gimbal motion blur. Rather than blindly grabbing frames at exact `1.000s` marks or bundling heavy `ffmpeg`/OpenCV binaries on Vercel, a pure HTML5 `<canvas>` selector (~2ms/frame) runs per 1-second bucket:
1. **Candidate Burst (3 candidates per second):** Sample `+0.0s`, `+0.33s`, and `+0.66s` onto a downscaled `160×90` grayscale canvas.
2. **Edge-Gradient Sharpness Score:** Compute `mean(|I[x+1,y] - I[x,y]| + |I[x,y+1] - I[x,y]|)`. Pick the **sharpest candidate** in the bucket. If the best score is below `MIN_SHARPNESS_FLOOR`, drop the frame and log `[FRAME_SELECTOR] Dropped blurred frame at t=04s`.
3. **Scene-Delta Check with Heartbeat (opt-in):** Extraction runs *before* the VLM sees anything, so it cannot know whether an entity is being tracked. The demo therefore keeps every sharp second (`retainStaticFrames: true`, default) so dwell times stay exact. With `retainStaticFrames: false`, near-identical static seconds (`delta < 1.8`) are skipped up to a `2s` heartbeat ceiling.

### 4.2 Site Plan, Scoped Telemetry & Scenario Files

**Site plan (`src/lib/site/site-plan.ts`).** This is the single source of truth for the demo site, *Sector 7 Logistics Plant* (400 × 260 m). It has six zones, each with a position on the plan, a patrol altitude and a security profile:

| Zone id | Name | Restricted hours | Loiter-watch | Normal activity |
| :--- | :--- | :--- | :--- | :--- |
| `MAIN_GATE` | Main Gate | open 24h | yes | vehicles at the barrier, staff arriving/leaving |
| `GARAGE` | Fleet Garage | 23:00–05:00 | no | fleet vehicles parking, servicing, departing |
| `PARKING` | Staff Parking | open 24h | yes | cars parking, people walking to vehicles |
| `WAREHOUSE` | Warehouse | 22:00–06:00 | yes | staff entering/leaving in working hours |
| `LOADING_DOCK` | Loading Dock | 22:00–05:00 | no | trucks docking, forklifts in the daytime |
| `PERIMETER_NORTH` | North Perimeter | always | yes | none, except scheduled patrols |

The site plan drives four things: the telemetry (GPS is computed from the zone's position on the plan), the policy rules (written against *zone properties*, not zone names), the dashboard map (live drone marker plus frame and alert counts per zone) and the upload zone picker. To model another site, edit this one file.

**Scenario file (`public/clips/*.scenario.json`).** Five fields; `droneId` is optional:
```json
{
  "clipId": "ford-lunch-01",
  "title": "Lunch Patrol — Fleet Garage",
  "video": "/clips/ford-lunch.mp4",
  "zone": "GARAGE",
  "startTime": "2026-12-07T12:15:00+05:30"
}
```
`parseScenarioManifest` (zod) validates it, and errors come back readable (unknown zone, malformed time). For each analysed frame, `resolveTelemetryPacket(scenario, offsetSec)` derives: `simulatedTimestamp = startTime + offset`, `simulatedHour`, `simulatedDate`, `zone` + `zoneName`, `lat/lng` = zone centre with a ±3 m hover orbit, and `altitudeM` = the zone's patrol altitude. Battery, speed, heading, gimbal and flight mode were removed: no rule or model used them.

**Custom upload (`Upload clip`).** Pick a zone on the site-plan map, choose a date and time, and select an `.mp4/.webm`. Optionally load a scenario JSON to prefill the form. The upload then runs through exactly the same pipeline as the demos.

**What each consumer gets from telemetry:**
| Consumer | Fields | Why |
| :--- | :--- | :--- |
| Stage 1 Vision Observer | local time + day part, reported zone name + description, approx. altitude, all labelled *"NOT visual evidence"* | To interpret the image (lighting, expected objects) without copying site names into captions |
| Stage 2 Policy Analyst | timestamp/hour, zone + "restricted right now?" + loiter-watch, plus the full site-plan table | The rules depend on time and zone properties |
| `frame_index` / `entity_sightings` / alerts | whole packet; zone, time and date as columns | Search by time/zone; same-day correlation |
| HUD / map | drone, zone, clock, altitude, GPS | Display only |

---

## 5. Storage Architecture & Postgres Schema

### 5.1 Where Each Piece of Data Lives
| Data Type | Storage Location | Lifecycle / Retention |
| :--- | :--- | :--- |
| **Demo MP4s & Telemetry JSONs** | `public/clips/` (Vercel CDN) | Static bundled assets. |
| **Raw Candidate Frames** | Browser RAM (`<canvas>`) | Discarded immediately after selecting sharpest 1 FPS frame. |
| **Active Clip Working Context** | Browser State + `missions.context_snapshot` | Lives during clip execution; synced to Postgres so refreshes preserve state. |
| **Indexed Frames & Thumbnails** | Supabase Postgres (`frame_index`) | Persisted across missions/reloads until `Reset Simulation`; includes compressed `~20KB` JPEG `thumbnail_data_url`. |
| **Cross-Clip Entities, Logs, Alerts** | Supabase Postgres (`entity_sightings`, `alerts`, `curated_logs`, `system_logs`, `missions`) | Persisted in Supabase; wiped cleanly on `Reset Simulation`. |

### 5.2 Supabase Postgres Tables (Drizzle ORM)
1. **`missions`:** `id`, `clipId`, `title`, `droneId`, `zone`, `startedAtSim`, `endedAtSim`, `status` (`RUNNING | COMPLETED`), `oneSentenceSummary`, `contextSnapshot` (JSONB), `createdAt`.
2. **`frame_index`:** `id`, `missionId` (FK), `frameNumber`, `offsetSec`, `simulatedTimestamp`, `zone`, `sharpnessScore`, `telemetry` (JSONB), `sceneCaption`, `objects` (JSONB), `searchText` (normalized lowercase string for fast SQL filtering), `thumbnailDataUrl` (`~20KB` compressed JPEG), `createdAt`.
3. **`entity_sightings`:** `id`, `entityKey` (resolved day identity, e.g. `veh-20261207-1`, shown as tag `V1`), `displayLabel`, `category`, `simulatedDate` (the **operational day** `YYYY-MM-DD`, 06:00 → 06:00), `missionIds` (JSONB array), `sightingCount`, `firstSeenAt`, `lastSeenAt`, `zones` (JSONB array).
4. **`alerts`:** `id`, `missionId` (FK), `frameId` (FK), `ruleId`, `severity` (`INFO | MEDIUM | HIGH | CRITICAL`), `title`, `reasoning`, `recommendation`, `simulatedTimestamp`, `zone`, `createdAt`.
5. **`curated_logs`:** `id`, `missionId` (FK), `simulatedTimestamp`, `zone`, `category` (`VEHICLE | LOITERING | INTRUSION | HAZARD | NORMAL`), `summary`, `linkedFrameId` (FK nullable), `createdAt`.
6. **`system_logs`:** `id`, `missionId` (FK), `frameNumber`, `stepType` (`FRAME_SELECTOR | TELEMETRY | IDENTITY | CONTEXT | VISION_OBSERVER | POLICY_ANALYST | SUMMARIZER | DB_INDEX`), `message`, `metadata` (JSONB), `createdAt`.

---

## 6. Memory & Identity Model

There are two memories, with different owners and lifetimes:

| | **Clip memory** (one patrol) | **Day memory** (all patrols of an operational day) |
| :--- | :--- | :--- |
| Lives in | `missions.contextSnapshot` (JSONB), owned by the server | `entity_sightings`, `frame_index`, `alerts`, `missions` |
| Contains | running narrative, track table (`T1`, `T2`…, dwell, actions), last 3 captions, `nextTrackNumber` | every patrol in time order, every resolved identity (`V1`, `P1`…) with the patrols it appeared in, every alert |
| Read by | Stage 1 (track table, narrative) and Stage 2 (dwell) | identity resolver (candidate images) and Stage 2 (as text) |
| Ends | when the clip ends | on **Reset**, or automatically at the **06:00 rollover** (a new operational day starts empty) |

Demo scenarios and uploads write to the same day memory, so the next patrol knows about everything before it. The browser never sends memory or telemetry; it sends the frame and its `offsetSec`, and the server rebuilds both from the DB. That is why memory survives reloads, restarts and serverless cold starts.

### 6.1 Per-frame flow (`POST /api/missions/analyze-frame`, SSE)
1. **Telemetry:** derived on the server from the mission's scenario (zone, start time) + `offsetSec`.
2. **Stage 1 · Vision Observer (Haiku):** receives the **previous analysed frame image and the current frame**, scoped telemetry (labelled "not visual evidence"), the **active track table**, the narrative and the last 3 captions. For each subject it returns `trackRef` (`"T1"` or `"new"`), `label` (what it is), `appearance` (stable traits), `plateText` (only if fully legible), `activity`.
3. **Identity, part 1 · in-clip tracker (code, deterministic) `assignTracks`:**
   - trust the VLM's `trackRef` when it names a live track of the same category not already claimed in this frame;
   - if the VLM said `new` but **exactly one** track seen in the last 3 s looks alike (appearance-token Jaccard ≥ 0.5), continue it (`APPEARANCE_FALLBACK`);
   - otherwise start a new track. Two lookalikes → no guess.
4. **Identity, part 2 · cross-patrol re-ID `matchAgainstDayMemory`** (only for a track's first frame):
   - candidates are today's identities of the same category, each with its best earlier frame;
   - an exact licence-plate match links immediately;
   - otherwise Sonnet compares the current frame with up to 3 candidate frames side by side and must reach confidence ≥ 0.7 to link. Anything weaker gets a new identity (`veh-<day>-<n>`).
   - The decision (method, confidence, reasoning, candidates) is logged as an `IDENTITY` step and shown in the frame inspector.
5. **Clip memory update:** dwell = `lastSeenSec − firstSeenSec + 1` per **track**, so a person who changes pose or wording keeps one dwell clock.
6. **Persist:** `frame_index` (objects carry `trackId` + `entityKey`), one `entity_sightings` row per identity per operational day.
7. **Stage 2 · Policy Analyst (Sonnet, text only, conditional):** runs when there is activity or a live track. It gets the rules, site plan, telemetry, Stage 1's subjects, the track dwell table and **TODAY'S MEMORY**, e.g.:
   ```
   - 12:15:00 Fleet Garage — "Lunch Patrol": Blue Ford parked at the garage.
   - 21:40:00 Main Gate — "Night Patrol" ← CURRENT PATROL
   - V1 [veh-20261207-1] vehicle "Blue Ford F150" — seen in 2 patrol(s) today: 12:15:00 Fleet Garage, 21:40:00 Main Gate (current); 11 frames ← IN THIS FRAME
   ```
   Stage 2 is the decision gatekeeper: it proposes alerts, and code de-duplicates them per mission and rule before they're saved.
8. **Mission complete:** Stage 3 writes the 1-sentence summary, which later patrols see in their day memory.

### 6.2 Re-ID retries
The first view of a subject is usually its worst (far away, entering). An uncertain track (a near-miss of at least 0.4) is retried on its next 2 frames. If a retry clears 0.7, the provisional identity is merged into the earlier one, including frames and sightings. If none does, Stage 2 is told "possibly V1 (0.60)" and may raise a hedged "possible repeat" alert.

### 6.3 Limits (stated honestly)
- Re-ID is visual judgement, not biometrics. Different lighting and angles (lunch vs night) can lower confidence below 0.7; the system then creates a new identity rather than linking wrongly. Plates, when legible, are exact.
- Two near-identical subjects in one frame are kept apart (one track can't be claimed twice), but a swap between them across seconds is possible.
- Legacy rows from the old label-based keys are ignored by day memory.

---

## 7. LLM-Evaluated Security Policy Rules & Dual Logs

### 7.1 Policy Rules Evaluated by Stage 2 LLM
Thin TypeScript helpers supply exact `simulatedHour`, per-track `dwellSeconds`, and resolved identities (`V1`, `P1`). **Stage 2 (`Policy Analyst LLM`)** evaluates the policy rules below against telemetry, full-clip context, and DB history—handling both defined policies and unforeseen anomalies:

| Rule ID | Policy Intent (`Visual Facts` + `Dwell` + `Telemetry` + `History`) | Severity | Expected Output & Recommendation |
| :--- | :--- | :--- | :--- |
| **`RULE_NIGHT_LOITERING`** | `person` in any **loiter-watch zone** (site plan: `MAIN_GATE`, `PARKING`, `WAREHOUSE`, `PERIMETER_NORTH`) during night hours (`22:00–05:00`), lingering (`dwellSeconds >= 4` or pacing) | `CRITICAL` | Alert: `"Person loitering at main gate, 00:01."` + operator recommendation (dispatch guard, hold drone on station). |
| **`RULE_RESTRICTED_HOURS_ACCESS`** | `person` or unrecognised `vehicle` in a zone **during that zone's restricted hours** from the site plan (e.g. Fleet Garage 23:00–05:00, Loading Dock 22:00–05:00, North Perimeter always) | `HIGH` | Restricted-access alert + verify-authorisation / guard-dispatch recommendation. |
| **`RULE_REPEAT_VEHICLE_ENTRY`** | A vehicle in this frame whose resolved identity (e.g. `V1`) appears in 2+ patrols of today's day memory | `MEDIUM` | Flags `"Blue Ford F150 entered twice today (12:15 & 21:40)."` + Recommendation: *"Verify against authorized visitor/delivery log."* |
| **`RULE_UNFORESEEN_HAZARD`** | Unexpected security/safety threat (fence climbing, fire/smoke, forced entry) in built-in or uploaded clips | `HIGH / CRITICAL` | Dynamic LLM-authored alert + tailored operator recommendation. |
| **`RULE_NORMAL_PATROL`** | Clip finishes with `0` triggered alerts / threats | `INFO` | Writes clean `"Everything normal"` confirmation to `curated_logs`. |

### 7.2 Dual Log Streams
1. **Full System Logs (`system_logs`):** Live technical trace of `[FRAME_SELECTOR]`, `[TELEMETRY]`, `[CONTEXT]`, `[VISION_OBSERVER]`, `[POLICY_ANALYST]` (or skip notice), and `[DB_INDEX]`.
2. **Curated Property Security Logs (`curated_logs`):** Clean, deduplicated timeline entries:
   - `"12:15 — Blue Ford F150 spotted at Garage."`
   - `"21:40 — Blue Ford F150 spotted at Main Gate (Entered twice today)."`
   - `"00:01 — Person loitering at Main Gate (6s dwell). Alert raised."`
   - `"03:00 — North Perimeter patrol complete. Everything normal."`

---

## 8. Dashboard UI, Search & Side Chat Panel

### 8.1 Main Window + Side Chat Layout
- **Top Bar:**
  - **3 Primary Simulation Buttons:** `Simulate Ford F150` (runs `12:15` Lunch + `21:40` Night sequentially) · `Simulate Midnight Loitering` (`00:01` Main Gate) · `Reset Simulation` — plus compact `Upload Clip` button (site-plan zone picker + date/time, optional scenario JSON prefill).
  - Live Telemetry HUD (`Drone ID`, `Zone`, `Simulated Clock`, `Altitude`, `GPS`).
  - **Site plan map** beside the camera feed: live drone marker on the active zone, indexed-frame and alert counts per zone.
- **Left/Center Main Workspace:**
  - **Drone Video Feed + Telemetry Overlay** + **1-Sentence AI Video Summary** banner.
  - **Chronological Property Timeline:** Visual day timeline (`12:15` → `21:40` → `00:01`); clicking any event jumps directly to its frames.
  - **Dual Logs & Alerts Views:** Clean tabs/split view for **Curated Security Logs**, **Alerts & Recommendations**, and **Full System Logs**.
  - **Queryable Frame Index Grid:** Indexed thumbnails with timestamps, zone tags, objects, and captions.
- **Right Side Chat Panel (Persistent):**
  - **Fast Direct Search (`GET /api/frames`):** Keyword filters (`"truck"`, `"MAIN_GATE"`, `"00:01"`) run `<100ms` SQL queries directly against `frame_index` and filter/highlight matching thumbnails in the Main Frame Grid.
  - **Agentic Follow-Up Q&A (`POST /api/chat`):** Natural-language questions (*"What objects were in the video?"*, *"Show all truck events of today"*, *"Why did you alert at midnight?"*) invoke Stage 3 LLM with **5 Drizzle-backed tools**:
    0. `get_day_memory(operationalDay?)` — the same cross-patrol memory Stage 2 reads
    0b. `zoom_on_object(frameId, target)` — **SAM 3.1** (Meta Model API, `sam-3.1` over `POST /v1/responses`) tracks a short noun phrase such as `"license plate"` through the frame's whole clip; the chat shows a looping magnified crop that follows the box, plus an overview. Pixels come from the original video (no enhancement), so the model never invents plate characters. Uploads fall back to the indexed frame image. Rate-limited (`SAM_ZOOM`: 40 per 15 min per IP, 600 per day) and cached per clip and target. Cost: about $0.04 per clip.
    1. `search_frames(query, category, zone, startTime, endTime, missionId)`
    2. `correlate_entity(entityQuery)`
    3. `get_alerts(severity, missionId)`
    4. `get_missions_and_logs(missionId)`
  - Answers render as markdown; every cited frame also appears as a thumbnail strip under the answer.
  - `search_frames` reports the true match count and samples evenly when more than 40 match, so nothing is silently dropped.
  - Answers include **clickable frame citation badges** (`[Frame #4 · 00:01:04]`) that automatically pull matching frames onto the main screen.

---

## 9. API Routes, Environment & Directory Layout

### 9.1 API Endpoints
| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/missions/start` | `POST` | Creates mission row + initializes fresh 3-tier clip context. |
| `/api/missions/analyze-frame` | `POST` | Stage 1 Vision Observer → identity (tracks + re-ID) → clip memory → conditional Stage 2 with day memory → persists DB rows → streams SSE events. |
| `/api/vision/zoom` | `POST` | SAM 3.1 zoom for `{ frameId, target }`; returns the per-frame box track. |
| `/api/frames/[id]` | `GET` | One frame's full analysis trail (steps, identity decision, alerts) for the frame inspector. |
| `/api/missions/complete` | `POST` | Runs Stage 3 Clip Summarizer → saves 1-sentence summary + finalizes `curated_logs`. |
| `/api/frames` | `GET` | Direct SQL query over `frame_index` by `q`, `object`, `zone`, `from`, `to`, `missionId`. |
| `/api/alerts` | `GET` | Returns raised `alerts` with reasoning & recommendations. |
| `/api/logs` | `GET` | Returns `curated_logs`, `system_logs`, and `missions` timeline. |
| `/api/chat` | `POST` | Tool-calling Side Chat Q&A returning text + cited frame IDs. |
| `/api/simulation/reset` | `POST` | Truncates/clears all simulated tables in Supabase Postgres for clean replay. |

### 9.2 Database Client Settings (Supabase Transaction Pooler)
`src/lib/db/index.ts` uses `prepare: false` **and `max_pipeline: 1`**. Supavisor transaction mode does not reliably answer postgres.js *pipelined* queries: in a direct test, 6 parallel queries on a 3-connection pool lost 15 of 30 queries, versus 0 of 30 with `max_pipeline: 1`. Lost queries hung every route that used `Promise.all` (`/api/logs`, `analyze-frame`, `complete`). `query_timeout: 15`, `queue_timeout: 10`, `max_lifetime: 300` and `keep_alive: 30` act as a backstop so a dead pooler socket fails fast and reconnects. On the client, every `fetch` has a timeout, so one hung request cannot fill the browser's 6-connections-per-host limit and freeze the dashboard.

### 9.3 Environment Variables (`.env.local` & Vercel Settings)
```env
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_REGION=us-east-1
BEDROCK_FRAME_MODEL=global.anthropic.claude-haiku-5-5
BEDROCK_REASONING_MODEL=global.anthropic.claude-sonnet-5-5
BEDROCK_SUMMARY_MODEL=global.anthropic.claude-sonnet-5-5
DATABASE_URL=postgresql://postgres.[ref]:[pw]@aws-0-[region].pooler.supabase.com:6543/postgres  # Transaction Pooler (Vercel runtime)
DIRECT_URL=postgresql://postgres.[ref]:[pw]@aws-0-[region].pooler.supabase.com:5432/postgres    # Session Pooler (drizzle-kit push)
```

### 9.4 Repository Structure
```text
flytbase/
├── Assignment.MD
├── Decision.md
├── Architecture.MD
├── Report.MD
├── package.json
├── drizzle.config.ts
├── public/clips/                # Demo MP4s + 5-field *.scenario.json files
├── src/
│   ├── app/
│   │   ├── page.tsx             # Main Operations Window + Side Chat Panel
│   │   └── api/
│   │       ├── missions/        # start, analyze-frame (SSE), complete
│   │       ├── frames/          # direct SQL frame search
│   │       ├── alerts/          # alerts + recommendations
│   │       ├── logs/            # system_logs + curated_logs + timeline
│   │       ├── chat/            # tool-calling side chat analyst
│   │       └── simulation/      # reset endpoint
│   ├── components/
│   └── lib/
│       ├── db/                  # Drizzle schema (6 tables) + Supabase Postgres client
│       ├── video/               # Canvas 3-cand/sec sharpness selector + telemetry sync/synth
│       ├── agent/               # Stage 1 Vision Observer, Stage 2 Policy Analyst, Stage 3 Summarizer & Chat Tools
│       ├── rules/               # Policy definitions (written against site-plan zone properties)
│       └── site/                # Demo site plan: zones, positions, security profiles
└── tests/                       # Vitest unit & integration suite
```

---

## 10. Demo Clips (As Recorded) & Scenario Playback

| Clip | Length | Telemetry | What the footage actually shows |
| :--- | :--- | :--- | :--- |
| `ford-lunch.mp4` | 10 s · 1280×720 · 24 fps | `12:15:00`, `GARAGE`, ~14 m | Daytime, oblique drone view of a logistics yard. A blue Ford F-150 sits beside the roll-up garage bays (yellow bollards, chain-link gate), then drives out through the gate and away down a tree-lined road (t≈8–9 s). |
| `ford-night.mp4` | 8 s · 1280×720 · 24 fps | `21:40:00`, `MAIN_GATE`, ~14 m | Night, wet road under floodlights at a guarded security gate (guardhouse, bollards, closed gate). Frame 1 is empty; from t≈1 s the same blue F-150 drives up the lane (rear view, tail lights on) and stops at the closed gate. |
| `midnight-loitering.mp4` | 10 s · 1280×720 · 24 fps | `00:01:00` on **2026-12-08**, `MAIN_GATE` | Night, a lamp-lit wet road beside a closed metal sliding gate. One person in a dark hoodie stands at the gate the whole time, pacing a little and touching the gate. Verified: `RULE_NIGHT_LOITERING` fires CRITICAL at 00:01:03 (4 s dwell). |

**Ford scenario = one continuous run.** `Simulate Ford F150` resolves both clips' telemetry and assets up front, then plays them back-to-back as a single scenario (`clip 1/2 → clip 2/2` in the Camera Feed header). Each clip is still its own mission with its own clip memory; the link between the two visits is the day memory: the night truck is re-identified as `V1` from the lunch patrol, which is what `RULE_REPEAT_VEHICLE_ENTRY` evaluates. During analysis the camera feed is paused and seeked to the exact second being analyzed, and the HUD clock shows the simulated time from the first second of each clip.

---

## 11. Testing & Scaling Blueprint (For Verification & Report)

### Automated Tests (Vitest)
- Canvas sharpness selector (rejects blurry synthetic frames, selects sharpest candidate per 1s window, preserves frames while an entity is tracked).
- Clip context builder (per-track dwell across 20+ frames, isolation across missions, legacy snapshot upgrade).
- Identity: track continuation, appearance fallback, ambiguity, category/staleness guards, plate shortcut, re-ID confidence threshold, hallucinated-key rejection; operational-day rollover.
- Clock and dwell helpers + mocked Stage 2 Policy Analyst evaluations (`RULE_NIGHT_LOITERING`, `RULE_REPEAT_VEHICLE_ENTRY`, `RULE_RESTRICTED_HOURS_ACCESS`, `RULE_NORMAL_PATROL`).
- Direct frame search queries (`GET /api/frames` by object, zone, time range).

### Production Scaling (100+ Docked Drones)
- **Ingestion:** Edge/cloud **RTSP/WebRTC → GStreamer/FFmpeg** sharpness-gated workers publishing keyframes + MAVLink telemetry to **Kafka/SQS** partitioned by `dockId`.
- **Two-Stage Cost Gatekeeping:** Lightweight GPU detector (**YOLOv8 / RT-DETR**) filters empty frames at the edge before invoking Bedrock Vision + Reasoning models, cutting inference volume by ~80–90%.
- **Storage:** Partition telemetry & frame embeddings in **TimescaleDB + `pgvector`** for hybrid time-series + semantic search, with raw clips archived in **S3/GCS**.
