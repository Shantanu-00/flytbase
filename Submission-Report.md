# Drone Security Analyst Agent — Design & Engineering Report

**FlytBase Agentic AI Engineer Hiring Assignment**

**Author:** Shantanu Awate · shantanu1.edu@gmail.com
**Submission date:** December 7, 2026
**Links:** [Live app — INSERT VERCEL URL] · [Video walkthrough — INSERT LINK]

---

## TL;DR

- **The problem.** A docked drone records flight after flight and nobody watches them. I built an agent that does: it reads each patrol clip together with its telemetry, describes what it sees second by second, remembers who and what it saw earlier in the clip and earlier in the day, raises alerts with recommendations, and turns every patrol into a searchable log you can chat with.
- **The pipeline.** The browser picks the sharpest frame each second. **Claude Haiku** describes the frame. Code keeps track of each subject. **Claude Sonnet** decides whether a subject was seen earlier today, then checks the security rules. Everything lands in **Postgres**, and a chat panel answers questions using six database and vision tools, including a **SAM 3.1** zoom that follows a license plate through the clip.
- **The hardest part was identity, not detection.** My first memory design kept track of things by the model's words ("blue Ford F150"). It fell apart on real footage: one person became five people, and the night truck never matched the lunch truck. I rebuilt it so that **what a subject is** (a track or a day identity like `V1` or `P1`) is kept separate from **how the model describes it**.
- **Where it stands.** All three demo scenarios work end to end on real drone footage:
  - **Ford F-150:** seen at lunch, then re-identified at night as the same vehicle (`V1`), and the "entered twice today" alert fires.
  - **Midnight loitering:** a CRITICAL alert at the 4th second the person is there, raised once.
  - **Chat:** answers come from the database and every answer links to real frames.
- **Tests:** 32 automated tests pass.

---

## 1. Product Spec & Assumptions

### Value to the property owner

Putting a docked drone on a large site lets an owner patrol the property without hiring extra guards, but it creates a simple headache: the drone records flight after flight, and nobody has time to watch all of it.

Without someone actively watching the feed, three things break down:

- **You find out too late.** If someone walks up to the main gate at midnight and hangs around, recorded video doesn't help until the next morning, after the damage is done. An owner needs an immediate alert telling them what is happening and what to do next.
- **Patterns get missed between flights.** A blue Ford F-150 parked near the garage at lunch looks completely normal. The same truck at the locked main gate at night is suspicious. Across shift changes and separate flights hours apart, people don't connect those dots.
- **Finding anything later takes forever.** When a manager wants a simple answer like "show me every truck that came by today" or "what happened at the gate last night?", someone has to dig through several flight recordings and scrub timelines to find a 10-second clip.

This agent handles all three. As each flight comes in, it reads the video alongside the drone's location and timestamp. It flags real problems right away instead of spamming noise, remembers vehicles and people across separate flights, and turns every flight into a searchable log you can query in plain English.

### Core requirements

1. **Video and telemetry together.** Pair each patrol clip with its telemetry (zone, GPS, altitude, timestamp) and extract one sharp keyframe per second from moving drone footage, without missing fast events.
2. **Memory across the whole clip and across the day.** The agent has to reason over *time*: how long someone has been at the gate, and whether this is the same truck as the one at lunch. A single frame can't answer either question.
3. **A see → judge → answer pipeline you can inspect.** Visual description, identity, rule checking and operator Q&A are separate steps. The expensive model only runs where it's needed, and when an output is wrong you can trace it to the step that produced it.
4. **A searchable frame index and summaries.** Every analysed frame is stored with its timestamp, zone and tracked subjects. Operators can filter ("show all truck events"), read a one-sentence summary per patrol, and ask follow-up questions in a chat.

### Assumptions & scope

- **Where the agent sits.** The property is an industrial facility with a drone-in-a-box system already deployed. Drones don't hover 24/7. They fly (1) scheduled patrols and (2) manual dispatches or automated triggers, such as a perimeter camera or gate sensor tripping. Conflicts between flights (for example, a second incident while a drone is already airborne) are handled upstream by FlytBase OS, backup docks or a dispatch gateway. **My agent sits after all of that:** it receives the footage and telemetry of a flight and makes sense of them. I deliberately didn't rebuild flight dispatch.
- **One patrol = one clip = one mission.** Each clip is analysed as its own mission with its own memory. Patrols are linked only through the day memory (Section 2.4).
- **The site is described as data.** The plant ("Sector 7 Logistics Plant", 400 × 260 m) is defined in one file, `site-plan.ts`, with six zones:

| Zone | Restricted hours | Watched for loitering | Normal activity |
| :-- | :-- | :-- | :-- |
| Main Gate | open 24 h | yes | vehicles at the barrier, staff arriving and leaving |
| Fleet Garage | 23:00–05:00 | no | fleet vehicles parking, being serviced, leaving |
| Staff Parking | open 24 h | yes | cars parking, people walking to cars |
| Warehouse | 22:00–06:00 | yes | staff in working hours |
| Loading Dock | 22:00–05:00 | no | trucks docking, forklifts by day |
| North Perimeter | always | yes | nothing except scheduled patrols |

  Each zone also has a position on the plan and a patrol altitude. Telemetry, the rules, the dashboard map and the upload zone picker all come from this one file. The rules are written against zone *properties* (restricted? watched for loitering?), not zone names. So modelling a different site means editing one file, not the code.
- **Telemetry is scoped to what's actually used.** A scenario is five fields: `{ clipId, title, video, zone, startTime }`. The server works out each frame's timestamp, GPS (the zone centre with a small hover orbit) and altitude from those fields plus the frame's offset in seconds. My first version had hand-written per-second waypoints with battery, speed, heading and gimbal angle. No rule used them, and the vision model copied site names from the telemetry into its captions. I cut them.
- **The operational day runs 06:00 → 06:00.** A midnight patrol at 00:01 on Dec 8 belongs to the same security "day" as the 21:40 patrol on Dec 7. That's how a night-shift guard thinks about it.
- **Real footage instead of text frames.** The brief allows frames simulated as text ("Frame 1: blue truck at gate"). I used real aerial video clips instead, because "describes frames meaningfully" is 25% of the grade and text frames can't test that. The output of my first stage *is* that text frame description. It's just produced from real pixels.

---

## 2. Architecture

### 2.1 End-to-end pipeline

```
 BROWSER (Next.js)                 SERVER (Vercel functions)                              SUPABASE POSTGRES
 ─────────────────                 ─────────────────────────                              ─────────────────
 Patrol clip (MP4) ──► Sharp-frame picker
                       (3 candidates/sec → sharpest)
                              │  sends ONLY: frame JPEG + offsetSec + missionId
                              ▼
                       POST /api/missions/analyze-frame  (live event stream)
                              │
                              ├─ Telemetry        rebuilt on the server from scenario + offsetSec
                              ├─ Clip memory      loaded from the DB ◄──────────────────── missions.context_snapshot
                              │
                              ├─ STAGE 1  Vision Observer — Claude Haiku 5.5
                              │     previous frame + current frame + track table + story so far
                              │     → caption, subjects[{trackRef, label, appearance, plate?, activity}]
                              │
                              ├─ IDENTITY
                              │     a) in-clip tracker (code): T1, T2…   keeps one clock per subject
                              │     b) day re-ID (Sonnet, images): a new track → known V1/P1 or a new one ◄── entity_sightings
                              │
                              ├─ Index the frame ─────────────────────────────────────────► frame_index (+ ~20 KB thumbnail)
                              │
                              ├─ STAGE 2  Policy Analyst — Claude Sonnet 5.5 (skipped on empty frames)
                              │     rules + site plan + telemetry + time on scene + TODAY'S MEMORY
                              │     → decision, alerts, recommendation, clean-log line ───► alerts, curated_logs
                              │
                              └─ every step streamed to the UI and saved ─────────────────► system_logs
 End of clip ─────────────► STAGE 3  Summariser — Sonnet → one-sentence summary ──────────► missions
 Side chat ───────────────► POST /api/chat — Sonnet + 6 tools ◄─────────────────────────── all tables
                              get_day_memory · search_frames · correlate_entity · get_alerts
                              get_missions_and_logs · zoom_on_object (SAM 3.1, Meta Model API)
 Search bar ──────────────► GET /api/frames — plain SQL filter, no LLM
```

### 2.2 What happens to one frame

1. **Pick a sharp frame (browser).** A moving drone produces a lot of motion blur, so grabbing the frame at exactly 1.000 s often lands on a smeared frame. For each second, the browser draws 3 candidates (at +0.00, +0.33 and +0.66 s) onto a small 160×90 grayscale canvas and scores sharpness by how strong the edges are. It keeps the sharpest. If even the best is too blurry, the second is dropped and logged. This takes about 2 ms per frame, with no ffmpeg or OpenCV on Vercel.
2. **Rebuild telemetry and memory on the server.** The browser sends only the image and its offset. The server rebuilds the telemetry from the mission's scenario and loads the clip memory from Postgres. So the browser can't tamper with either, and memory survives page reloads and serverless cold starts.
3. **Stage 1, the Vision Observer (Haiku), only describes what it sees.** It gets **the previous frame and the current frame side by side**, the table of subjects being tracked, the story of the clip so far, and the telemetry clearly labelled *"NOT visual evidence"*. For each subject it returns:
   - which track it continues (`T1`, or `new`)
   - `label`: what it is
   - `appearance`: stable traits only
   - `plateText`: only if fully legible
   - `activity`: what it is doing now

   It never raises alerts.
4. **Identity** (Section 2.4) works out who each subject is: within the clip, and against everything seen earlier today.
5. **Indexing.** The frame row stores the caption, the subjects with their track and identity, a search-text field and a ~20 KB thumbnail.
6. **Stage 2, the Policy Analyst (Sonnet), only judges.** It is text-only and never sees pixels. It gets the rules, the site plan, the telemetry, Stage 1's subjects, the time each track has been on scene and **today's memory**. It returns a decision, alerts with reasoning and a recommendation, and a line for the clean log. It is skipped on frames with no activity and no live track.
7. **Code has the last word.** Stage 2 only *proposes* alerts. Code saves them, enforces one alert per rule per patrol, and streams them to the dashboard.
8. **End of clip.** Stage 3 writes a one-sentence summary. Later patrols that day see it in their day memory.

### 2.3 Two memories, with different owners and lifetimes

| | **Clip memory** (one patrol) | **Day memory** (all patrols, 06:00 → 06:00) |
| :-- | :-- | :-- |
| Contents | The story so far (2–4 sentences, rewritten each frame); the track table (`T1`…: label, appearance, first and last seen, time on scene, actions, linked identity); the last 3 captions; the previous frame image | Every patrol in time order with its summary; every identity (`V1`, `P1`…) and which patrols it appeared in; every alert |
| Stored in | `missions.context_snapshot`, owned by the server | `entity_sightings`, `frame_index`, `alerts`, `missions` |
| Read by | Stage 1 and Stage 2 | Identity matching (as images), Stage 2 (as text), chat (`get_day_memory`) |
| Ends | When the clip ends | On Reset, or automatically at the 06:00 rollover |

**Why two memories?** I wanted the night clip to *know* the lunch truck existed without *seeing* the lunch clip. Clip memory is never shared between clips, so the model can't hallucinate a truck at night just because it saw one at lunch. Day memory crosses clips only as structured facts and chosen reference images. Stage 2 sees it like this:

```
Operational day 2026-12-07 (06:00 → 06:00). All patrols today, oldest first:
- 12:15:00 Fleet Garage — "Lunch Patrol": blue Ford F-150 parked in its stall, then left through the gate.
- 21:40:00 Main Gate — "Night Patrol" ← CURRENT PATROL
- V1 vehicle "Blue pickup truck (Ford F-150 style)" — seen in 2 patrol(s) today:
  12:15:00 Fleet Garage, 21:40:00 Main Gate (current) ← IN THIS FRAME
```

Neither model keeps any state between calls. Memory is only what the prompt carries, and code decides what goes into it.

### 2.4 Identity: tracks within a clip, identities across the day

**Part 1 — tracking within the clip (code, deterministic).** Stage 1 says which track each subject continues. Code accepts that only if:
- the track exists, is the same category, and was seen recently;
- no other subject in the same frame already claimed it.

If Stage 1 says `new` but **exactly one** recent track looks alike (at least 50% of the appearance words overlap), the code continues that track. With two lookalikes it doesn't guess. The time on scene is counted **per track** (`last seen − first seen + 1`), so a person who goes from "standing" to "walking" keeps one clock.

**Part 2 — matching against today's identities.** This runs only on a track's first frame.
- **Plate match:** if a legible plate matches one already seen today, link immediately.
- **Otherwise, Sonnet compares images.** It sees the current frame next to the best earlier frame of up to 3 identities seen today in the same category. It's told to compare stable features (make and model, body shape, clothing, build), not pose or lighting tint. **It must reach confidence ≥ 0.7 to link.** Below that, a new identity is created. Wrongly merging two different vehicles is worse than missing a match.
- **Retry on a better view.** The first view of a subject is usually its worst: far away and just coming into frame. If the first comparison is a near miss (≥ 0.4), it's retried on the subject's next 2 frames. If a retry clears 0.7, the temporary identity is merged into the earlier one, frames and sightings included. Any hedged "possible repeat" alert is then upgraded in place.
- **Logged and visible.** Every decision (method, confidence, reasoning, candidates) is saved as an `IDENTITY` step and shown in the frame inspector.

### 2.5 Rules: code supplies the facts, the LLM makes the judgment

Plain `if/else` thresholds break on anything I didn't predict: someone climbing a fence, smoke, or an uploaded clip of an unknown place. Sending every frame to a big model to decide everything is slow and expensive. So I split the work:

- **Code computes the facts:** the local hour, time on scene per track, day identities, how many patrols each identity appeared in, whether the zone is restricted *right now*, and which rules already fired in this patrol.
- **Sonnet makes the call**, using four written rules and the site plan:

| Rule | When it fires | Severity |
| :-- | :-- | :-- |
| `RULE_NIGHT_LOITERING` | A person in a loiter-watched zone, 22:00–05:00, on scene ≥ 4 s or pacing | CRITICAL |
| `RULE_RESTRICTED_HOURS_ACCESS` | A person or unrecognised vehicle in a zone during *that zone's* restricted hours | HIGH |
| `RULE_REPEAT_VEHICLE_ENTRY` | A vehicle in this frame whose identity appears in 2+ patrols today | MEDIUM |
| `RULE_UNFORESEEN_HAZARD` | Anything else urgent: fence climbing, forced entry, fire, smoke, weapons | HIGH / CRITICAL |

- **Two log streams:**
  - **System logs** record every step: frame picker, telemetry, identity, memory, vision, analyst (or the reason it was skipped), and what was saved.
  - **Curated logs** are the clean timeline an owner would read, with an "Everything normal" line for quiet patrols.

### 2.6 The operator side: dashboard, chat and zoom

- **Dashboard:**
  - camera feed with a telemetry overlay
  - a site-plan map showing the live drone position and frame and alert counts per zone
  - a property timeline
  - curated logs, alerts with recommendations, and system logs
  - a day memory panel listing identities like `V1` and `P1` and the patrols they appeared in
  - a searchable frame grid
  - a **frame inspector**: for any frame, the sharpness scores of all 3 candidates, what Stage 1 saw, the identity decision with its confidence and reasoning, Stage 2's decision, and any alerts
- **Search bar:** a plain SQL filter over the frame index (by keyword, zone or time). It's instant and uses no LLM.
- **Chat:** Sonnet with six tools, starting with `get_day_memory` for any question that spans patrols. Answers lead with a one-sentence answer and up to 4 bullets. Answers render as markdown, and every `[Frame #id · time]` citation is a clickable chip with a thumbnail strip underneath. `search_frames` reports the true number of matches and samples evenly when more than 40 match, so it never silently drops frames.
- **Zoom (SAM 3.1).** "Zoom in on the truck's plate" makes the chat pick the best frame and send a short noun phrase ("license plate") to **SAM 3.1** on Meta's Model API. SAM tracks that object through the whole clip, and the chat shows a looping, magnified crop that follows the box. The pixels come from the original video with no enhancement, and the model is told never to invent plate characters. Results are cached per clip and target, and it costs about $0.04 per clip.

---

## 3. How the Design Evolved

These are the decisions I'm proudest of, because each came from something breaking.

### 3.1 Memory and identity: three versions

| Version | Design | What broke |
| :-- | :-- | :-- |
| **1** | A sliding window of the last 5 frames | A 20–60 s clip forgets its own start. The agent can't tell "this person has been here 30 s" from "this person just arrived", and for loitering that difference is everything. |
| **2** | A running story plus a table keyed by a **cleaned-up version of the model's label** (`blue-ford-f150`) | **It failed on real footage.** The loitering person became **5 different entities** ("person-in-dark-hoodie-standing-at-gate", "…-walking-beside-gate", …), so their time on scene kept resetting. At night, from behind and under floodlights, the truck was described as *"dark blue pickup truck approaching the main gate"*. That's a different key from `blue-ford-f150`, so the "entered twice" alert never fired. The chat then answered "How many times did the F150 enter today?" with **"no entries"**. |
| **3 (current)** | **Identity is separate from description.** Tracks (`T1`) within a clip are judged visually by the vision model and checked by code. Day identities (`V1`, `P1`) are matched across patrols by comparing images, with a confidence bar and retries. | On the same footage: **1 person, 1 clock, 10 sightings.** The night truck was scored 0.60 on its first view, re-checked on the next frame at 0.72, and **merged into V1**. The repeat alert fired. |

The lesson: **using the model's words as an ID is fragile.** The same object gets described differently every second. Identity has to be its own step, with its own evidence and its own confidence score.

### 3.2 Other decisions I made and what I changed

**Rejected 4–5 second sampling and kept 1 FPS.** Early on, the AI coding assistant suggested sampling one frame every 4–5 seconds to cut API cost. I rejected it. On a moving drone, a fast vehicle or a person at a gate can pass completely unseen between 5-second gaps, and time on scene becomes a guess. The prototype stays at 1 FPS. That clearly needs a smarter, adaptive rate before fleet scale (Section 7).

**Handled blur cheaply: pick the best of 3 frames instead of heavy filters.** The AI's first frame picker took one frame per exact second, as if the footage came from a fixed CCTV camera. When I told it this was a moving drone, it suggested Laplacian-based blur detection and heavier computer-vision filtering. That's worth testing later, but tuning those filters properly wasn't realistic in 48 hours. Instead I built a simple, reliable version: sample 3 frames per second and keep the sharpest.

**Kept every sharp second instead of skipping "static" frames.** I first had the picker skip near-identical seconds to save calls. Then I realised the picker runs *before* the vision model, so it can't know whether a "static" frame contains someone being tracked. Skipping made time on scene wrong exactly in the loitering case. The demo now keeps every sharp second, and skipping is an opt-in setting.

**Rejected SAM 3.1 as a pre-filter, then used it where it fits.** My first idea for reducing 1-FPS costs was putting Meta's SAM 3.1 in front of the vision model to detect and track objects cheaply, and only forward interesting frames. Checking real pricing and behaviour showed a trade-off:
- **Price.** In video mode, SAM 3.1 ($0.20 per 1,000 frames, with a 50-frame minimum) is much cheaper than a heavy reasoning model like Claude Sonnet (~$0.007/frame). But in per-image mode ($2.50 per 1,000 images) it is *more* expensive than lightweight vision models like Claude Haiku 5.5 or Amazon Nova Lite.
- **What it can find.** SAM 3.1 only tracks short noun prompts given upfront ("person", "truck"). It can't flag something unexpected, like smoke or a broken pipe, unless a language model tells it what to look for.
- **Where it did fit:** the operator asks a question like "zoom in on the plate". A short noun phrase, run on one whole clip in video mode, is exactly what SAM is good at and cheap at. So it became a chat tool instead of a gate.

**Cut telemetry to what's used.** The first scenario files carried per-second battery, speed, heading and gimbal angle. No rule used them, they were tedious to write, and the vision model started putting "Sector 7 main gate" into captions because it read the site name from telemetry. Now a scenario is five fields. Stage 1 sees only the time and zone, labelled *"NOT visual evidence"*. Stage 2 sees the full site plan, because the rules need it.

**Why I skipped CLIP, BLIP and LangChain.**
- **BLIP** writes generic captions that miss the details that matter for security, like *blue Ford F-150* versus *a truck*.
- **CLIP** is great for vector image search across millions of frames, but it can't reason about activity or rules. It belongs in production-scale search, not in place of a vision model.
- **LangChain:** skipping it in favour of a direct pipeline on the Vercel AI SDK kept latency predictable and avoided hidden retry loops around safety alerts. Every step is plain TypeScript I can read.

### 3.3 Tool & model choices

| Component | Chosen | Alternatives considered | Why |
| :-- | :-- | :-- | :-- |
| Stage 1: describing frames | **Claude Haiku 5.5** (Bedrock) | Amazon Nova 2 Lite, Llama 4 Scout, BLIP, SAM 3.1 per image | Fast and cheap, with reliable structured output. Picks up colour, make and activity, and can compare two frames to keep tracks |
| Identity matching | **Claude Sonnet 5.5 comparing images** + exact plate match | Matching on label text; CLIP embeddings | Text failed in practice (Section 3.1). A vision model can explain *why* two vehicles match, and that explanation is logged |
| Stage 2: rules and alerts | **Code-computed facts + Sonnet** (text only) | Pure `if/else`; pure LLM | Predictable numbers with flexible judgment, and it handles cases nobody wrote a rule for |
| Summary and chat | **Sonnet + 6 tools** | Vector store (Chroma / Pinecone) | Answers come from real rows, cite frames, and filter exactly by time, zone and identity |
| Zoom | **SAM 3.1 (video mode)** | Image upscaling | Tracks one object through the whole clip, and shows the original pixels without inventing plate characters |
| Orchestration | **Vercel AI SDK** | LangChain | Lightweight and typed, nothing hidden |
| Storage | **Supabase Postgres + Drizzle**, thumbnails stored in the row | Storage bucket; SQLite | One store for frames, identities, alerts, logs and rate limits |
| App and hosting | **Next.js 16 on Vercel** | Python/Streamlit on a free tier that sleeps | One deployment, live streaming, frame picking in the browser so no ffmpeg on the server |
| Footage | **Aerial clips I generated with Google Flow** + 5-field scenario files | Text-only fake frames | Tests real description, drone parallax, and the same truck in day vs night lighting |

---

## 4. Results (copied from the live database, not written by hand)

**Frame descriptions (Stage 1).** Note the separate `appearance` field, which is what identity matching uses:
> **Garage, 12:15:00:** "A blue pickup truck is parked in a marked stall in front of a fleet service building with closed roll-up bay doors, viewed from an elevated oblique angle on a sunny afternoon."
> *appearance:* "Metallic blue pickup truck, crew cab, chrome trim, viewed from rear-oblique above"
>
> **Main Gate, 21:40:** "The dark blue pickup truck, tail lights lit, continues up the access road toward the closed sliding gate at night, with the guardhouse on the right and bollards and floodlights illuminated."
>
> **Main Gate, 00:01:** "A person in a dark hooded jacket reaches toward the metal sliding gate on wet pavement under a streetlight at night."

**Matching the truck across patrols (from the identity log):**
```
21:40:01  T1 new track → new identity V2 (NO_MATCH, 0.60)
          "Both are blue crew cab pickups seen from above and behind with lit red tail lights…
           night lighting and the steep angle limit certainty, since the plate and tailgate are not visible."
21:40:02  T1 continued → re-identified on retry 2: V2 merged into V1 (VISUAL_REID, 0.72)
21:40:03+ T1 continued → = V1
```
The first, poor view was correctly *not* merged. The next view cleared the bar, and the system merged the two identities.

**Repeat-vehicle alert (Stage 2):**
> **MEDIUM: "Repeat vehicle confirmed: blue pickup at Main Gate, 21:40 (earlier at Fleet Garage 12:15)"**
> *Recommendation:* "Have the guardhouse check the plate and driver against the authorised fleet or visitor list before opening the gate. Compare the plate with the 12:15 Fleet Garage footage to confirm or rule out the match…"

**Midnight loitering alert (Stage 2):**
> **CRITICAL: "Person loitering at main gate, 00:01."**
> *Reasoning:* "Person P1 in a dark hoodie is at the Main Gate, a loiter-watch zone, at 00:01 (night hours 22:00-05:00). The track has dwellSeconds=4 (threshold >= 4)… Context: a repeat blue pickup was flagged at this gate at 21:40, so activity here tonight is worth correlating."
> *Recommendation:* "Dispatch the guard on duty to the Main Gate… Keep the drone on station… confirm the sliding gate is secured, and review the 21:40 pickup sighting for any link."

The midnight alert *on its own* links back to the 21:40 truck. That's the day memory doing its job: 00:01 belongs to the same operational day.

**One-sentence summaries (Stage 3):**
> **Lunch:** "During the lunch patrol of the Fleet Garage, a metallic blue Ford F-150 style crew cab pickup sat parked in its stall by the closed roll-up doors, then exited through the chain-link gate and drove away along the road, with no people, other vehicles or alerts observed."
> **Night:** "A dark blue pickup truck with its tail lights lit drove slowly up the empty access road toward the closed sliding gate at the Main Gate at night, was the only subject observed, and was flagged as a repeat vehicle previously seen at the Fleet Garage at 12:15."

**Follow-up questions (chat):**
> **Q: "How many times did the blue Ford F150 enter today?"**
> A: "The blue Ford F-150 appeared in 2 patrols today, as vehicle V1. 12:15:00, Fleet Garage, parked then left through the chain-link gate; 21:40:00, Main Gate, drove up to the closed sliding gate and triggered the MEDIUM repeat-vehicle alert…"
>
> **Q: "Zoom in on the license plate of the truck at the main gate"**
> A: "SAM found and tracked the plate on the blue pickup (V1) at the Main Gate… The plate was tracked across 147 frames and is visible from about 1.9 s to 8 s of the clip. Best match confidence is 0.82… Read the characters from the zoom video, because I can't confirm them from the tracking data."

**Unexpected result from a mismatched upload.** I uploaded the *daytime* garage clip but told the app it was the Loading Dock at 23:30. The analyst raised the restricted-hours alert, which is correct given the telemetry. It also noticed on its own that the picture didn't match the clock:
> "…the Stage 1 caption describes bright daytime lighting, which conflicts with the night telemetry, so the visual and telemetry data should be verified."

I never wrote a rule for that. It's exactly the kind of case where an LLM-based judge beats hand-written `if/else` rules.

---

## 5. Testing & What Testing Found

### 5.1 Automated tests: 32 tests in 5 suites, all passing (`npx vitest run`)

| Suite | What it checks |
| :-- | :-- |
| `frame-selector` (3) | Sharpness scoring, picking the sharpest of 3, rejecting blurry frames, keeping frames while a subject is tracked |
| `context-and-telemetry` (9) | Time on scene per track across 22 frames; last-3-captions buffer capped; isolation between clips; upgrading old memory snapshots; local timezone; **06:00 day rollover**; checking scenario files; site-plan geometry; telemetry for uploads |
| `identity` (10) | Continuing a track; appearance fallback; **no guess when two lookalikes**; category and staleness checks; one claim per track per frame; plate shortcut; **0.7 re-ID bar**; rejecting identity keys the model made up; colour synonyms; entity tags |
| `policy-and-queries` (4) | The rule prompt; the site plan in the Stage 2 prompt; mocked Stage 2 runs for night loitering and repeat vehicles (with day memory showing V1 in 2 patrols) |
| `rate-limit` (3) | Reading the client IP correctly on Vercel; a clear error message; HTTP 429 with `Retry-After` |

### 5.2 Scenario matrix (real footage, live Bedrock and Supabase)

| Test | Input | Expected | Result |
| :-- | :-- | :-- | :-- |
| Daytime vehicle log | F-150 at the Fleet Garage, 12:15 | Logged with description, zone and time; no alert | ✅ |
| **Repeat vehicle, day → night** | Same F-150 at the Main Gate, 21:40, rear view under floodlights | Re-identified as V1; MEDIUM "seen earlier today" | ✅ (0.60 on the first view → 0.72 on the retry → merged) |
| Midnight loitering | Person at the Main Gate, 00:01 | Quiet until ≥ 4 s; one CRITICAL alert with a recommendation; no repeats | ✅ (alert at 00:01:03; one person, one clock) |
| After-hours access (upload) | Vehicle at the Loading Dock, 23:30 | HIGH restricted-hours alert | ✅ (also flagged the daylight/clock mismatch) |
| No hallucination | "What happened at the warehouse at 3am?" | Says there's no coverage; doesn't invent anything | ✅ |
| Frame index and chat | "truck", "MAIN_GATE", "What objects were in the video?" | Matching frames and times; answers citing real frames | ✅ (every cited frame checked against the database) |
| Zoom | "Zoom in on the plate" | SAM tracks the plate through the clip; no made-up characters | ✅ (147 frames, confidence 0.82) |

### 5.3 Testing the chat against the database

I didn't stop at "it answers". I sent 8 real questions through the chat route and checked every claim and every cited frame ID against the database. Citations were clean (0 made-up frame IDs), but it found four real problems, which I then fixed:

| Found | Cause | Fix |
| :-- | :-- | :-- |
| "How many times did the F150 enter?" → **"no entries"** | Label-based identity (Section 3.1); "enter" taken literally | Identity rework + a `get_day_memory` tool the chat must call first for questions spanning patrols |
| Tables and `**bold**` shown as raw text in the side panel | The panel printed plain text | Markdown rendering + "answer first, at most 4 bullets, no tables" |
| "What objects were in the video?" missed most of the midnight frames | `search_frames` silently cut results at 30 and reported 30 as the total | It now returns the real count and samples evenly when more than 40 match |
| Long answers padded with unrelated alerts | No style guidance | Answer-first instructions; "the video" = the latest patrol |

### 5.4 Limits I'm stating openly

- **Re-ID is a visual judgement, not a plate or biometric match.** The day/night match cleared the bar at 0.72 against a threshold of 0.70, which isn't a big margin. When the system is unsure, it creates a new identity rather than merging wrongly, and an uncertain match surfaces as a hedged "possible repeat". Plates, when legible, give an exact match.
- **Two near-identical subjects** in one frame are kept apart, but they could swap tracks across seconds.
- **Frames run in order, one after another,** because each frame needs the previous one: about 8–12 s per frame. A 10 s clip takes about 1.5–2 minutes to analyse.
- **The demo is shared.** All reviewers share one database, so *Reset* clears it for everyone.

### 5.5 Guardrails

- **Blur:** keeping the sharpest of 3 frames stops blurry frames from producing wrong descriptions.
- **No duplicate alerts:** each rule fires once per patrol. A "possible" alert is upgraded in place, not duplicated.
- **Answers from the data:** the chat answers only from tool results, and links every claim to a frame.
- **The server owns state:** telemetry and memory are rebuilt on the server, and the browser can't inject them.
- **Protecting a public demo:**
  - limits per IP and per day, stored in Postgres so they hold across all serverless instances
  - at most 25 frames per patrol
  - a size cap on frames sent
  - separate limits for SAM zoom (40 per 15 min per IP, 600 per day)
  - every request checked against a schema

  A reviewer clicking around can't drain the AWS budget.
- **Failing fast instead of hanging:** timeouts on every browser request, Bedrock call and database query. If one frame fails, it's logged and skipped, and the scenario keeps going.

### 5.6 A real bug I had to hunt down

Clicking *Simulate Ford F150* did nothing: no clock, no frames. I ran the dashboard in headless Chrome and logged every request. The 6 startup API calls never returned, so the 7th (the scenario file) waited forever behind Chrome's limit of 6 connections per site. Supabase and Bedrock were both up.

**The cause:** the postgres.js driver sends several queries down one connection at once (pipelining), and Supabase's transaction pooler doesn't reliably answer that. In a direct test, 6 parallel queries over 3 connections **lost 15 of 30 queries**. With `max_pipeline: 1` it lost **0 of 30**.

**The fix:** that setting, plus query and queue timeouts, plus request timeouts in the browser so a single hung call can never freeze the dashboard again.

---

## 6. Performance & Cost (measured)

| Step | Average | Max |
| :-- | :-- | :-- |
| Stage 1 vision (Haiku, 2 images) | 3.0 s | 5.2 s |
| Stage 2 policy (Sonnet, text) | 3.7 s | 9.4 s |
| Re-ID (Sonnet, up to 4 images) | first frame of a new track only | — |
| Whole patrol, 8–10 frames | 82–121 s | — |
| Chat answer | ~10 s; ~30 s with a SAM zoom | — |

**An honest note on the cost gate.** Stage 2 is skipped on empty frames, but in my three demo clips a subject is on screen in almost every second, so it was skipped on **only 1 of 28 frames**. The gate pays off on real patrols, which are mostly empty perimeter and transit footage. My demo clips are deliberately busy.

---

## 7. Scaling From One Dock to 100+

- **Flights, not 24/7 streams.** Docked drones fly scheduled and triggered patrols, so the unit of work is *one patrol*. Video and telemetry go into a queue (Kafka or SQS) split by `dock_id`. Worker processes keep no state of their own: each picks up a patrol and loads its memory from the database. The prototype already works this way, because the server rebuilds telemetry and memory from Postgres for every frame.
- **Move frame picking to the edge.** The browser picker becomes GStreamer/FFmpeg workers at the dock or in the cloud, taking the RTSP/WebRTC video stream, doing the same blur check, and publishing keyframes plus MAVLink telemetry.
- **The 1-FPS cost problem.** Running 1-FPS vision analysis across hundreds of drones is too expensive for routine empty patrols. Production needs an adaptive frame rate that accounts for drone camera motion: 1 FPS when activity or fast scene changes are detected, sparser during empty transit or clear perimeter sweeps.
- **Tiered models.** A cheap detector first (YOLO or RT-DETR at the edge, or SAM 3.1 in video mode at $0.20 per 1,000 frames), then Haiku for descriptions, and Sonnet only for identity matches and escalations.
- **Identity at scale.** Comparing images with an LLM works for a handful of candidates per day. With hundreds of vehicles per site, it becomes: plate OCR first, then image embeddings (CLIP/SigLIP in pgvector) to shortlist the top 3, then the LLM decides only the close calls. That's the same funnel as today, with cheaper first steps.
- **Search across the fleet.** Split the index by `site_id` and operational day, using TimescaleDB for telemetry and pgvector for "find frames that look like this". Full-resolution video goes to S3 with expiry rules.
- **Separate tenants.** Give each site its own data scope (and each reviewer session in the demo), instead of today's shared tables.

---

## 8. How I Worked With AI

### Breaking the problem down before prompting

Before asking for any code, I worked out how industrial drone docks actually operate: scheduled patrols plus triggered dispatches, not 24/7 static CCTV, and FlytBase OS already owns the flying. That set the boundary: my agent analyses footage and telemetry, it doesn't dispatch drones. I split the work into see → judge → answer, with frame picking in the browser. Then I wrote the architecture spec *with* Claude Code, in a "grill me" session where it questioned my design, and only had it write code once the spec was settled.

I ran **two Claude Code agents in parallel**. One built features. The other audited what had been built against the database and the assignment. The audit agent's chat test is what caught the "no entries" answer and the silent truncation (Section 5.3).

### Where I steered or overrode the AI

| Area | What AI suggested | Why I pushed back | What I built |
| :-- | :-- | :-- | :-- |
| Sampling rate | 1 frame every 4–5 s to save cost | Fast events pass unseen in 5 s gaps; time on scene becomes a guess | 1 FPS, with adaptive sampling planned for scale |
| Blur | Exact 1 s grabs (assumed fixed CCTV), then Laplacian filters | Exact grabs hit blur on a moving drone; filter tuning was too risky in 48 h | Pick the sharpest of 3 frames per second in the browser |
| Context | Sliding window of the last 5 frames | Forgets the start of the clip, which breaks loitering | Clip memory + day memory |
| Identity | Use a cleaned-up version of the model's label as the key | Real footage gave 5 IDs for one person and no day/night truck match | Tracks + image-based re-ID with a confidence bar and retries |
| Alerting | Hard-coded `if/else` thresholds | Breaks on anything unforeseen and on uploaded clips | Code computes the facts, Sonnet judges against written rules, code deduplicates |
| Telemetry | Rich per-second waypoints (battery, heading, gimbal…) | No rule used them, and the model copied site names into captions | 5-field scenarios; telemetry computed from the site plan |
| SAM 3.1 | A pre-filter in front of the vision model | Pricier per image, and can't catch anything nobody asked for | Kept it out of the main pipeline; used it for operator zoom |
| SDK usage | Code from older AI SDK versions in its training data | The installed `ai@7` has different APIs | Made it read the installed SDK docs in `node_modules` first |
| Debugging | "Supabase or Bedrock is probably down" | Both answered in about 1–4 s | Traced it in headless Chrome to query pipelining, then proved it with a 30-query test |

**What AI generated:** Claude Code wrote the first versions of the frame picker, the Stage 1 and Stage 2 prompts, the rule definitions, the identity module and the dashboard. I set the boundaries, chose what code decides versus what the LLM judges, rewrote the rules around zone properties, and pushed the memory design through its three versions. *(Edit this to match exactly what happened.)*

**New to me:** *(fill in honestly, e.g. vision models on Bedrock, tool calling in the Vercel AI SDK, SAM 3.1, Supabase's connection poolers, sharpness scoring on canvas.)*

---

## 9. Next Steps

1. **Stronger re-ID:** plate OCR on the SAM crop, then embedding shortlists, then the LLM decides. Also tune the 0.7 bar on a labelled set of same and different vehicles instead of choosing it by hand.
2. **Try decision models in the alert step.** Models that output a structured choice (IGNORE / LOG / ALERT / ESCALATE_TO_HUMAN) with a calibrated confidence score in one pass, instead of free text. That could cost less, run faster, never produce malformed JSON, and act as a confidence gate before waking a human guard. *(Name specific models only after checking they are real and public.)*
3. **Adaptive sampling that understands drone motion:** a change detector that accounts for the drone's own camera movement (or SAM 3.1 in video mode), switching between 1 FPS during events and sparse sampling when nothing is happening.
4. **Live feeds:** RTSP/WebRTC video plus MQTT telemetry instead of recorded MP4s, with handoff between docks so one identity can be followed across drones.
5. **Operator feedback loop:** mark alerts and identity merges as right or wrong on the dashboard, and feed that back into per-site rules and the re-ID threshold.
6. **A separate demo space per reviewer session.**
