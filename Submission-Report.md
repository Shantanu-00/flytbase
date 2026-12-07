# Drone Security Analyst Agent — Design & Engineering Report

**FlytBase Agentic AI Engineer Hiring Assignment**

**Author:** Shantanu Awate · shantanu1.edu@gmail.com
**Submission date:** December 7, 2026
**Links:** [Live app — INSERT VERCEL URL] · [Video walkthrough — INSERT LINK]

---

## TL;DR

- A docked drone records flight after flight and nobody watches them. I built an agent that watches them for you. It reads each clip together with its telemetry, describes what it sees second by second, remembers what it saw earlier in the clip and earlier in the day, raises alerts with recommendations, and turns every flight into a searchable log you can chat with.
- **Pipeline:** the browser picks the sharpest frame each second. **Claude Haiku** describes each frame. **Claude Sonnet** checks the security rules, but only when something is in the frame. Everything lands in **Postgres**, and a chat panel answers questions by calling database tools.
- **The main idea is memory.** Each clip gets its own fresh memory with three layers, so frame 20 still remembers frame 1 and one clip never leaks into another. The only thing carried *between* clips is a small structured record: "this vehicle was already seen today at 12:15 in the garage."
- **What works and what doesn't:** midnight loitering, after-hours access, the frame index, the summaries and the chat all work on real drone footage. Linking the Ford across its two visits **did not work reliably**, because the vision model named the same truck differently at night. Section 5 covers why and how I'd fix it.

---

## 1. Product Spec & Assumptions

### Value to the property owner

Putting a docked drone on a large site lets an owner patrol the property without hiring extra guards, but it creates a simple headache: the drone records flight after flight, and nobody has time to watch all of it.

Without someone actively watching the feed, three things break down:

- **You find out too late.** If someone walks up to the main gate at midnight and hangs around, recorded video doesn't help until the next morning, after the damage is done. An owner needs an immediate alert telling them what is happening and what to do next.
- **Patterns get missed between flights.** A blue Ford F-150 parked near the garage at lunch looks completely normal. The same truck at the locked main gate at night is suspicious. Across shift changes and separate flights hours apart, people don't connect those dots.
- **Finding anything later takes forever.** When a manager wants a simple answer like "show me every truck that came by today" or "what happened at the gate last night?", someone has to dig through several flight recordings and scrub timelines to find a 10-second clip.

This agent handles all three. As each flight comes in, it reads the video alongside the drone's location and timestamp. It flags real problems right away instead of spamming noise, remembers vehicles across separate flights, and turns every flight into a searchable log you can query in plain English.

### Core requirements

1. **Video and telemetry together.** Pair each flight clip with time-aligned telemetry (zone, GPS, altitude, timestamp, battery) and extract one sharp keyframe per second without missing fast events.
2. **A three-part agent pipeline: see, judge, answer.** Keep visual description, rule checking and operator Q&A as separate stages. That way each stage can be inspected, the expensive model only runs when it's needed, and a bad output can be traced to the stage that produced it.
3. **Memory across the whole clip, and across the day.** The agent has to reason about *time*: how long a person has been standing there, and whether this truck was here earlier today. One frame on its own can't tell you either.
4. **A searchable frame index and a summary.** Store every analysed frame with its timestamp, zone and detected objects, so operators can filter ("show all truck events"), get a one-sentence summary per flight, and ask follow-up questions.

### Assumptions & scope

- **Industrial drone dock setup.** The property is an industrial facility with a drone-in-a-box system already deployed. Drones do not hover 24/7. They fly (1) scheduled patrols and (2) manual dispatches or automated triggers, such as a perimeter camera or gate sensor tripping. Conflicts between flights (for example, a second incident while a drone is already airborne) are handled upstream by FlytBase OS, backup docks or a dispatch gateway. **My agent sits after all of that:** it receives the footage and telemetry of a flight and makes sense of them. I deliberately didn't rebuild flight dispatch.
- **Telemetry arrives clean and in sync with the video.** Telemetry is kept **separate from the video**, not burned into the pixels, the same way real drones send it on its own channel. Each demo clip has a small scenario file: `{ clipId, title, video, zone, startTime }`.
- **The site is defined as data.** The plant is described in one file with six zones: Main Gate, Fleet Garage, Parking, Warehouse, Loading Dock and North Perimeter. Each zone has a map position, a patrol altitude, whether it is watched for loitering, its restricted hours, and what normal activity looks like there. GPS and altitude are computed from the zone's position. The security rules are written against these zone *properties*, not hard-coded zone names, so describing a different site means editing one file.
- **Real footage instead of text frames.** The brief allows frames simulated as text ("Frame 1: blue truck at gate"). I used real aerial video clips instead, because describing frames well is 25% of the grade and text frames can't test that. The output of my first stage *is* that text frame description. It's just produced from real pixels.

---

## 2. System Architecture

```
 BROWSER (Next.js)                         SERVER (Vercel functions)                     SUPABASE POSTGRES
 ─────────────────                         ─────────────────────────                     ─────────────────
 Drone clip (MP4) ──► Sharp-frame picker
                      (3 candidates/sec,
                       keep the sharpest)
 Scenario file ─────► Telemetry for each   ──► POST /analyze-frame (live stream)
 (zone, start time)   second (GPS, alt,         │
                      battery, heading)         ├─ STAGE 1  Vision Observer — Claude Haiku 5.5
                                                │   frame + telemetry + clip memory
                                                │   → caption, objects[], hasActivity,
                                                │     updated running story
                                                │
                                                ├─ Update clip memory (dwell computed in code) ──► missions.context_snapshot
                                                ├─ Index the frame ──────────────────────────────► frame_index (+ ~20KB thumbnail)
                                                ├─ Day memory: seen earlier today? ─────────────► entity_sightings
                                                │
                                                ├─ STAGE 2  Policy Analyst — Claude Sonnet 5.5
                                                │   runs ONLY if something is in the frame
                                                │   → decision, alerts[], recommendation ────────► alerts, curated_logs
                                                │
                                                └─ every step streamed back live ───────────────► system_logs
 Live logs / alerts / frame grid ◄──────────────┘

 End of clip ───────────────────────────► STAGE 3  Summariser — Claude Sonnet ─────────────────► missions.summary
 Side chat: keyword ────────────────────► GET /api/frames (plain SQL filter, no LLM)
 Side chat: question ───────────────────► POST /api/chat — Sonnet + 4 database tools
                                          search_frames · correlate_entity · get_alerts · get_missions_and_logs
                                          → answer with clickable [Frame #id · time] links
```

### How the parts work together

**Picking sharp frames in the browser.** A moving drone produces a lot of motion blur, so grabbing the frame at exactly every 1.000 s often lands on a smeared frame. For each second, the browser draws 3 candidate frames (at +0.00, +0.33 and +0.66 s) onto a small 160×90 grayscale canvas. It scores sharpness by how strong the edges are (the average brightness difference between neighbouring pixels) and keeps the best one. If even the best is below a minimum sharpness, it drops that second and logs it. This takes about 2 ms per frame and needs no ffmpeg or OpenCV on Vercel's servers.

**Stage 1, the Vision Observer (Claude Haiku 5.5).** Its only job is to *see*. It gets the image, that second's telemetry and the clip memory, and returns structured output checked against a schema: a scene caption, objects (category, label, attributes, activity, confidence), a `hasActivity` flag, and an updated running story of the clip. It makes no security decisions.

**Stage 2, the Policy Analyst (Claude Sonnet 5.5).** Its only job is to *judge*. It gets Stage 1's description, the telemetry, the clip memory, the day's history from the database, the site plan and the rules. It returns a decision, any alerts with reasoning and a recommendation, and an entry for the clean log. **It is skipped entirely on empty frames** (no activity and nothing being tracked). Those frames are still indexed, but the expensive model never sees them.

**Stage 3, the summariser and chat.** When a clip ends, Sonnet writes a one-sentence summary from the frame captions and the running story, and makes sure the clean log has either the events or an "Everything normal" line. The chat panel uses the same model with four database tools, so every answer comes from stored records and links to the frames it's based on.

### The memory design (how the agent keeps context across the whole video)

This is the part I spent the most thought on.

**First attempt: a sliding window of the last 5 frames.** I dropped it quickly. With a 20–60 s clip, the agent forgets what happened at the start, so it can't tell "this person has been here for 30 seconds" from "a person just walked in". For loitering that difference is everything.

**What I built: three layers of memory per clip, reset for every new clip.**

| Layer | What it holds | Why |
| :-- | :-- | :-- |
| **1. Running story** | A 2–4 sentence summary of the clip from 0 s to now, rewritten by Stage 1 each frame | Frame 20 remembers frame 1 without resending 20 images |
| **2. Entity tracker** | For each object: first seen, last seen, **time on scene computed in code**, sighting count, actions | Exact numbers for rules like "≥ 4 s at the gate". An LLM is bad at arithmetic; code isn't |
| **3. Last 3 frames** | Captions and objects of the previous 3 seconds | Short-term motion: walking away, stopping, pacing |

**Clips are isolated.** Clip 1's images and story are never put in Clip 2's prompt. I did this on purpose: I didn't want the model to "remember" a truck at night just because it saw one at lunch.

**What carries between clips: one structured fact.** The `entity_sightings` table keeps a normalised name for each entity (for example `blue-ford-f150`) per simulated day, with the missions, zones and times it appeared in. When a new clip sees an entity, Stage 2 is told: *"blue-ford-f150: seen across 2 missions today, first seen 12:15 in GARAGE."* That's enough to raise "entered twice today", and it can't cause the model to hallucinate visual details from another flight.

The clip memory is also saved to Postgres after every frame, so refreshing the page mid-flight doesn't lose it.

### Rules: code supplies the facts, the LLM makes the judgment

My first version of the alerts was plain `if/else` thresholds. They break on anything I didn't predict: a person climbing a fence, smoke, or a user-uploaded clip of a place I've never seen. Sending every frame to a big model to decide everything is slow and expensive.

So I split the work:

- **Code computes the facts:** the local hour, time on scene, normalised entity names, how many missions saw an entity today, and which alerts already fired in this flight.
- **Sonnet makes the call,** using four written rules plus the site plan:

| Rule | When it fires | Severity |
| :-- | :-- | :-- |
| `RULE_NIGHT_LOITERING` | Person in a loiter-watched zone, 22:00–05:00, staying ≥ 4 s or pacing | CRITICAL |
| `RULE_RESTRICTED_HOURS_ACCESS` | Person or unrecognised vehicle in a zone during *that zone's* closed hours (from the site plan) | HIGH |
| `RULE_REPEAT_VEHICLE_ENTRY` | A vehicle that already appeared in an earlier mission today (≥ 2 missions) | MEDIUM |
| `RULE_UNFORESEEN_HAZARD` | Anything else urgent: fence climbing, forced entry, fire, smoke, weapons | HIGH / CRITICAL |

- **Code enforces deduplication.** Each rule fires at most once per flight, so a person standing at the gate for 30 seconds produces one CRITICAL alert, not 30.
- **Two log streams:**
  - **System logs:** every step, i.e. frame picked, telemetry synced, memory updated, what the vision model saw, what the analyst decided (or that it was skipped), and what was saved.
  - **Curated logs:** the clean timeline a property owner would actually read.

---

## 3. Experiments, Iterations & Tool Choices

### Decisions I made and what I changed

**Rejected 4–5 second sampling and kept 1 FPS.** Early on, the AI coding assistant suggested sampling one frame every 4–5 seconds to cut API cost. I rejected it. On a moving drone, a fast vehicle or a person at a gate can pass completely unseen between 5-second gaps, and dwell time becomes a guess. The prototype stays at 1 FPS for reliable capture and exact dwell. That clearly needs a smarter, adaptive sampling rate before fleet scale (Section 6).

**Handled blur cheaply: pick the best of 3 frames instead of heavy filters.** The AI's first frame picker took one frame per exact second, as if the footage came from a fixed CCTV camera. When I told it this was a moving drone, it suggested Laplacian-based blur detection and heavier computer-vision filtering. That's worth testing later, but tuning those filters properly wasn't realistic in 48 hours. Instead I built a simple, reliable version on the frontend: sample 3 frames per second and keep the sharpest.

**Kept every sharp second instead of skipping "static" frames.** I first had the picker skip near-identical seconds to save calls. Then I realised the picker runs *before* the vision model, so it can't know whether the person in a "static" frame is someone being tracked. Skipping frames made dwell times wrong exactly in the loitering case. The demo now keeps every sharp second, and skipping is an opt-in setting.

**Looked at SAM 3.1 as a cheaper pre-filter, then checked the cost and what it can do.** My first idea for reducing 1-FPS costs was putting Meta's SAM 3.1 in front of the vision model to detect and track objects cheaply, and only forward interesting frames. Checking real pricing and behaviour showed a trade-off:

- **Price.** In video mode, SAM 3.1 ($0.20 per 1,000 frames, with a 50-frame minimum) is much cheaper than a heavy reasoning model like Claude Sonnet (~$0.007/frame). But in per-image mode ($2.50 per 1,000 images) it is *more* expensive than lightweight vision models like Claude Haiku 5.5 or Amazon Nova Lite.
- **What it can find.** SAM 3.1 only tracks short noun prompts given upfront ("person", "truck"). It can't flag something unexpected, like smoke or a broken pipe, unless a language model tells it what to look for.
- **Decision:** keep the prototype to Haiku for describing frames plus conditional Sonnet for judging, and revisit SAM 3.1 in video mode as a pre-filter once we're processing continuous streams.

**Why I skipped CLIP, BLIP and LangChain.**
- **BLIP** writes generic captions that miss the details that matter for security, like *blue Ford F-150* versus *a truck*.
- **CLIP** is great for vector image search across millions of frames, but it can't reason about activity or rules. It belongs in production-scale search, not in place of a vision model.
- **LangChain:** skipping it in favour of a direct three-stage setup with the Vercel AI SDK kept latency predictable and avoided hidden retry loops around safety alerts. Every step is about 30 lines of TypeScript I can read.

**Used a separate Postgres table for day memory instead of one long prompt.** Putting the whole day's captions into the prompt would technically "remember" the lunch truck. But it grows with every flight, costs more each time, and lets the night clip borrow visual details from the lunch clip. A database lookup returning one line is cheaper, bounded, and easy to audit.

### Tool & model choices

| Component | Chosen | Alternatives considered | Why |
| :-- | :-- | :-- | :-- |
| Stage 1: frame description | **Claude Haiku 5.5** (Bedrock) | Amazon Nova Lite, BLIP, SAM 3.1 per-image, a big model on every frame | Fast, cheap, reliable structured output that captures colour, model and activity. Nova Lite is cheaper but was less consistent in my tests (*edit if you didn't test it*) |
| Stage 2: rules and alerts | **Code-computed facts + Claude Sonnet 5.5** | Pure `if/else`; pure LLM with no computed facts | Predictable numbers, flexible judgment, and Sonnet only runs when something is in the frame |
| Stage 3: summary and chat | **Claude Sonnet 5.5 + 4 database tools** | Vector store (Chroma / Pinecone) | Answers come from real rows, link to frames, and filter exactly by time, zone and object |
| Orchestration | **Vercel AI SDK** (`generateText` + schema-checked output, `streamText` with tools) | LangChain | Lightweight, typed, nothing hidden |
| Storage | **Supabase Postgres + Drizzle** (thumbnails stored in the row) | Supabase Storage bucket; SQLite | One store for frames, entities, alerts and logs; no bucket or CORS setup |
| App and hosting | **Next.js 16 on Vercel** | Python/Streamlit on a free tier that sleeps | One deployment, live streaming, frame picking in the browser so no ffmpeg on the server |
| Test footage | **Aerial drone clips I generated with Google Flow** + scenario files | Text-only fake frames | Tests real description, drone parallax and night lighting |

---

## 4. Results (copied from the live database, not written by hand)

**Frame descriptions (Stage 1, Fleet Garage, 12:15):**
> "A blue Ford-style pickup truck is parked in a marked lot in front of closed roll-up dock doors under bright daylight, with no people visible."

**Midnight loitering alert (Stage 2, Main Gate, 00:01:03):**
> **CRITICAL: "Person loitering at main gate, 00:01."**
> *Reasoning:* "A person in a dark hoodie has stood stationary beside the main gate for 4 consecutive seconds (dwellSeconds=4, 4 sightings) at 00:01 local time, which is within night hours (22:00-05:00) in a loiter-watch zone (MAIN_GATE)."
> *Recommendation:* "Dispatch the nearest guard or patrol to the Main Gate to verify the person's identity and purpose. Keep the drone on station to monitor and record, check the gate lock and barrier for tampering, and use the PA or floodlights to challenge the person if needed."

The alert fired at the **4th second** of presence (the threshold) and only once. The seconds before it stayed clear.

**One-sentence summaries (Stage 3):**
> *Lunch:* "During the Garage zone lunch patrol, a blue Ford F-150-style pickup was observed parked in a marked bay near closed roll-up doors and later seen driving away along a tree-lined street, with no people, other vehicles, or safety/security events and no alerts raised."
> *Midnight:* "During the midnight patrol of the Main Gate, a single person in a dark hoodie was observed standing and briefly walking along the fence beside the sliding gate for the full clip, triggering a critical loitering alert."

**Curated log (what the owner reads):**
```
12:15  GARAGE     VEHICLE    Blue Ford F-150 spotted parked at Garage bay, then seen driving away; no alerts raised.
21:40  MAIN_GATE  VEHICLE    Dark blue pickup truck approached the closed main gate at 21:40 on a wet driveway; no people or hazards observed.
00:01  MAIN_GATE  LOITERING  Person in dark hoodie loitering beside the main gate at 00:01 for 4+ seconds.
```

**Unexpected result from a mismatched upload.** I uploaded the *daytime* lunch clip but told the app it was the Loading Dock at **23:30**. The analyst raised the after-hours alert, which is correct given the telemetry. It also noticed on its own that the picture didn't match the clock:
> "Note the Stage 1 caption describes bright daytime lighting, which conflicts with the night telemetry, so the visual and telemetry data should be verified." → *"…flag the daylight vs 23:30 mismatch for a camera/telemetry clock check."*

I never wrote a rule for that. It's exactly the kind of case where an LLM-based judge beats hand-written `if/else` rules.

**Speed (production build, live Supabase and Bedrock):** about 7 s for the first frame (cold start) and about 3 s for later frames with Stage 1 only. About 8–9 s per frame when Stage 2 also runs. The full Ford scenario (10 + 8 frames, two flights) runs in about 3 minutes.

---

## 5. Testing, Failure Modes & Guardrails

### Automated tests: 18 tests in 4 suites, all passing (`npx vitest run`)

- **Frame picker:** sharpness scoring, picking the sharpest of 3 candidates, rejecting blurry frames, keeping frames while an entity is tracked.
- **Memory and telemetry:** normalising entity names (`blue-ford-f150`); time on scene kept correctly across 22 frames, with the last-frames buffer capped at 3; isolation between clips; local timezone handling; generating telemetry for uploaded clips.
- **Rules:** the rule prompt's format, and mocked Stage 2 runs for night loitering and repeat vehicle entry.
- **Rate limiting:** reading the client IP correctly on Vercel, a clear error message, and returning HTTP 429 with `Retry-After`.

### Scenario matrix, run on the deployed app with real footage

| Test | Input | Expected | Result |
| :-- | :-- | :-- | :-- |
| Daytime vehicle log | Blue F-150 at the Garage, 12:15 | Logged with description, zone and time; no alert | ✅ Pass |
| Midnight loitering | Person at the Main Gate, 00:01 | Empty seconds stay clear; one CRITICAL alert at ≥ 4 s with a recommendation; no repeats | ✅ Pass |
| After-hours access | Vehicle at the Loading Dock, 23:30 (upload) | HIGH restricted-hours alert | ✅ Pass (also flagged the daylight/clock mismatch) |
| Repeat vehicle, same name | Same clip uploaded twice on the same day | MEDIUM repeat-entry alert on the 2nd mission | ✅ Pass |
| **Repeat vehicle across day and night** | F-150 at lunch → same F-150 at the gate at 21:40 | MEDIUM "entered twice today" | ❌ **Fail, see below** |
| Frame index and chat | "truck", "MAIN_GATE", "what objects were in the video?" | Matching frames and timestamps; answers that link to frames | ✅ Pass |

### What failed and why: matching the Ford across day and night

The memory design worked. The **naming** didn't. At lunch the vision model labelled the truck *"Blue Ford F-150-style pickup truck"* → `blue-ford-f150`. At night, under floodlights and seen from behind, it said *"Dark blue pickup truck approaching the main gate"*. That became the key `dark-blue-pickup-truck-approaching-the-main-gate`, so to the database it was a different vehicle. My name-normalising function only merges the two when the make ("F150") appears in the label. The model also let the activity ("approaching the main gate") leak into the label.

When the names *do* match (the same clip uploaded twice), the repeat-entry alert fires correctly. So the flaw is in **identifying the same vehicle again (re-identification)**, not in memory or rules. Fixes, in order of effort:

1. **Tell Stage 1 to describe identity and activity separately:** label = colour + body type + make (if visible), and activity goes in its own field.
2. **Match on attributes, not the exact name:** match on category + colour group + body type, and treat make as a bonus when it's visible.
3. **Let the LLM decide the close calls:** when a new vehicle is close to one already seen today, ask Stage 2 *"is this the same vehicle as X?"*, show both thumbnails, and save its yes/no with a confidence score.
4. **In production:** match on a plate read from OCR or on image embeddings (CLIP/SigLIP), not words.

### Guardrails

- **Blur:** keeping the sharpest of 3 frames stops blurry frames from producing wrong descriptions.
- **No duplicate alerts:** each rule fires once per flight. Continued presence updates the tracker instead of repeating the alert.
- **Answers from the data:** the chat only answers from tool results over the indexed records and links every claim to a frame.
- **Protecting a public demo:** limits per IP and per day, stored in Postgres so they hold across all server instances; at most 25 frames per flight; a size cap on frames sent; and checked inputs on every route. A reviewer clicking around can't drain my AWS budget.
- **Failing fast instead of hanging:** timeouts on every browser request, Bedrock call and database query. If one frame fails, it's logged and skipped, and the rest of the scenario keeps going.

### A real bug I had to hunt down

Clicking *Simulate Ford F150* did nothing: no clock, no frames. I ran the dashboard in headless Chrome and logged every request. The 6 startup API calls never returned, so the 7th (the telemetry file) waited forever behind Chrome's limit of 6 connections per site. Supabase and Bedrock were both up.

**The cause:** the postgres.js driver sends several queries down one connection at once (pipelining), and Supabase's transaction pooler doesn't reliably answer that. In a direct test, 6 parallel queries over 3 connections **lost 15 of 30 queries**. With `max_pipeline: 1` it lost **0 of 30**.

**The fix:** that setting, plus query and queue timeouts, plus request timeouts in the browser so a single hung call can never freeze the dashboard again.

---

## 6. Scaling From One Dock to 100+

- **Flights, not 24/7 streams.** Docked drones fly scheduled patrols and triggered flights, so the unit of work is *one flight*. Video and telemetry go into a queue (Kafka or SQS) split by `dock_id`. Worker processes keep no state of their own: each worker picks up a flight and loads its memory from the database. That's the same model the prototype uses, where the memory is saved after every frame.
- **Move frame picking to the edge.** The browser picker becomes GStreamer/FFmpeg workers at the dock or in the cloud, taking the RTSP/WebRTC video stream, doing the same blur check, and publishing keyframes plus MAVLink telemetry.
- **The 1-FPS cost problem.** Running 1-FPS vision analysis across hundreds of drones is too expensive for routine empty patrols. Production needs an adaptive frame rate that accounts for drone camera motion: 1 FPS when activity or fast scene changes are detected, sparser during empty transit or clear perimeter sweeps. Stage 2 is already skipped on empty frames, and in my test clips it ran only on frames that contained something.
- **Tiered models.** A cheap detector or tracker first (YOLO or RT-DETR at the edge, or SAM 3.1 in video mode at $0.20 per 1,000 frames), then Haiku or Nova Lite for descriptions, and Sonnet only for escalations.
- **Search across the fleet.** Split the index by `site_id` and date, using TimescaleDB for telemetry and pgvector with CLIP/SigLIP embeddings for "find frames that look like this". Full-resolution video goes to S3 with expiry rules. The cross-flight memory table generalises from "today on one site" to "the last N days across all docks on a site".
- **Multi-tenant demo.** Today all reviewers share one database, and *Reset* wipes it for everyone. The next step is giving each browser session its own database scope.

---

## 7. How I Worked With AI

### Breaking the problem down before prompting

Before asking for any code, I worked out how industrial drone docks actually operate: scheduled patrols plus triggered dispatches, not 24/7 static CCTV, and FlytBase OS already owns the flying. That set the boundary: my agent analyses footage and telemetry and doesn't dispatch drones. I split the work into three parts (see, judge, answer), with frame picking in the browser. Then I wrote the architecture spec *with* Claude Code, using a "grill me" session where it questioned my design. I only had it write code once the spec was settled.

### Where I steered or overrode the AI

| Area | What AI suggested | Why I pushed back | What I built |
| :-- | :-- | :-- | :-- |
| Sampling rate | 1 frame every 4–5 s to save cost | Fast events pass unseen in 5 s gaps; dwell becomes a guess | 1 FPS, with adaptive sampling planned for scale |
| Blur | Exact 1 s grabs (assumed fixed CCTV), then Laplacian filters | Exact grabs hit blur on a moving drone; filter tuning was too risky for 48 h | Pick the sharpest of 3 frames per second in the browser |
| Context | Sliding window of the last 5 frames | Forgets the start of the clip, which breaks loitering and whole-clip context | Three-layer clip memory + a separate day-memory table |
| Alerting | Hard-coded `if/else` thresholds | Breaks on anything unforeseen and on uploaded clips | Code computes the facts, Sonnet judges against written rules, code deduplicates |
| Pipeline | One big model / heavy framework | Slow and expensive on empty frames; mixes seeing with judging | 3 separate stages; Stage 2 skipped on empty frames |
| Cost pre-filter | SAM 3.1 in front, assuming it's always cheaper | Real pricing: cheap in video mode, pricier per image, and can't catch unprompted anomalies | Kept Haiku + conditional Sonnet; SAM 3.1 noted for streaming scale |
| SDK usage | Code from older AI SDK versions in its training data | The installed `ai@7` has different APIs | Made it read the installed SDK docs in `node_modules` before writing code |
| Debugging | "Supabase or Bedrock is probably down" | Both answered in about 1–4 s | Traced it in headless Chrome to query pipelining, then proved it with a 30-query test |

**What AI generated:** Claude Code wrote the first versions of the frame picker, the Stage 1 and Stage 2 prompts, the rule definitions and the dashboard. I rewrote the rule wording to work on zone properties, changed the memory design, and chose which parts are code and which are judged by the LLM.

**New to me:** *(fill in honestly, e.g. vision models on Bedrock, the Vercel AI SDK's tool calling, Drizzle, Supabase's connection poolers, sharpness scoring on canvas.)*

---

## 8. Next Steps

1. **Fix vehicle re-identification** (Section 5): separate identity from activity in Stage 1, match on attributes, and let the LLM decide close calls using both thumbnails. This is the one thing standing between the prototype and the "entered twice today" story.
2. **Try decision models in the alert step.** Right now, alert reasoning uses text-generating LLMs alongside rules. I want to try models that output a structured choice with a calibrated confidence score instead of free text, picking from IGNORE / LOG / ALERT / ESCALATE_TO_HUMAN in one pass. That could cost less, run faster, never produce malformed JSON, and act as a confidence gate before waking a human guard. *(Name the specific models only after checking they are real and public. See the note at the end.)*
3. **Adaptive sampling that understands drone motion:** a change detector that accounts for the drone's own camera movement (or SAM 3.1 in video mode), switching between 1 FPS during events and sparse sampling when nothing is happening, without being fooled by normal gimbal movement.
4. **Live feeds:** RTSP/WebRTC video plus MQTT telemetry instead of recorded MP4s, with handoff between docks so one entity can be followed across drones.
5. **Operator feedback loop:** mark alerts as valid or false positive on the dashboard, and feed that back into per-site rules and thresholds.
6. **A separate demo space per session,** so reviewers don't reset each other.
