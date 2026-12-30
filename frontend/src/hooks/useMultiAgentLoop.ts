import { BACKEND_BASE } from "../lib/backend";
// ══ CONFIG ══
const EDGE_PROXY_BASE = BACKEND_BASE;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB6ZW9pbHZxZXl1aGVzbGtmaGpxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzgzNDM2MjEsImV4cCI6MjA5MzkxOTYyMX0.f9ewqw57exbpvMcG_SUgXPytztDC08oeSFe3DTC9atc";

export interface MultiAgentResult {
  reply: string;
  ifc_url?: string;
  steps: string[];
  mcp_session_id?: string;
  element_count?: number;
  file_size?: number;
  /** The build hit its time limit, so the model is unfinished. */
  partial?: boolean;
}

export interface ReferenceImageInput {
  url: string;
  caption?: string;
}

export interface ClarifyQuestion {
  id: string;
  question: string;
  options: string[];
  default: string;
}

export interface ClarifyResponse {
  needs_clarification: boolean;
  questions: ClarifyQuestion[];
  assumptions: string[];
  /** The brief to actually build from (original + answers + explicit defaults). */
  refined_brief: string;
  round: number;
}

/** Pre-build design conversation: asks whether the brief is missing key
 *  parameters and, if so, returns a few short questions with defaults. Never
 *  throws - on any failure it returns "no questions" so a build is never blocked. */
export async function clarifyBrief(plan: {
  client_requirements: string;
  answers?: string;
  round?: number;
  skip?: boolean;
  has_images?: boolean;
  questions_asked?: ClarifyQuestion[];
}): Promise<ClarifyResponse> {
  const fallback: ClarifyResponse = {
    needs_clarification: false,
    questions: [],
    assumptions: [],
    refined_brief: plan.answers ? `${plan.client_requirements}\n\nClarifications from the user:\n${plan.answers}` : plan.client_requirements,
    round: plan.round ?? 0,
  };
  try {
    const res = await fetch(`${EDGE_PROXY_BASE}/agent-bim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify({ action: 'clarify', plan }),
      signal: AbortSignal.timeout(110000),
    });
    if (!res.ok) return fallback;
    const data = await res.json();
    if (data?.status !== 'success') return fallback;
    return {
      needs_clarification: data.needs_clarification === true && Array.isArray(data.questions) && data.questions.length > 0,
      questions: Array.isArray(data.questions) ? data.questions : [],
      assumptions: Array.isArray(data.assumptions) ? data.assumptions : [],
      refined_brief: typeof data.refined_brief === 'string' && data.refined_brief.trim() ? data.refined_brief : fallback.refined_brief,
      round: typeof data.round === 'number' ? data.round : fallback.round,
    };
  } catch (e) {
    console.warn('[clarify] failed, building without questions:', e);
    return fallback;
  }
}

/** Answers a question about the design in chat. Nothing is built or changed.
 *  Throws on failure so the caller can say so instead of showing a made-up answer. */
export async function askQuestion(messages: { role: string; content: string }[], modelContext?: string | null): Promise<string> {
  const res = await fetch(`${EDGE_PROXY_BASE}/agent-interpreter`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
    },
    body: JSON.stringify({ messages, forceQuestion: true, modelContext: modelContext ? modelContext.slice(0, 60000) : undefined }),
    signal: AbortSignal.timeout(110000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (typeof data?.answer !== 'string' || !data.answer.trim()) throw new Error('empty answer');
  return data.answer.trim();
}

/** Enough to resume an in-flight build from a fresh page load - everything
 *  the next `build_code` poll needs, plus what's needed to re-show the chat
 *  bubble it belongs to. Persisted to localStorage (see App-level usage) so a
 *  visitor who closes the tab while queued/building can come back later and
 *  pick up exactly where they left off, instead of losing the build. */
export interface ActiveBuildState {
  continuation: any;
  sessionId: string;
}

/**
 * Direct build path for the Antigravity engine (USE_ANTIGRAVITY_ENGINE=true
 * on the Lambda): sends the user's raw message straight to agent-bim's
 * build_code action, skipping the interpreter/architect/reviewer chain
 * entirely. Those existed to compensate for direct-model pipelines that
 * couldn't reliably interpret a brief, design a correct structure, AND
 * self-check their own output in one pass - Antigravity (a real agentic
 * coding CLI) already does all three itself within a single headless run,
 * confirmed this session on both a cellular and a braced cofferdam build
 * (correct structure-type reasoning, thousands of elements, full materials,
 * self-verified against get_scene_info before export). Routing through three
 * extra LLM calls first would just add latency for output agy already
 * produces on its own.
 */
export async function runAntigravityBuild(
  userMessage: string,
  clientSessionId: string,
  onStep: (step: string) => void,
  onAssistantMessage?: (msg: any) => void,
  images: ReferenceImageInput[] = [],
  /** Resume an already-started build instead of starting a new one - the
   *  initial build_code call is skipped entirely and polling picks up from
   *  this saved continuation. */
  resume?: ActiveBuildState,
  /** Fired after every poll that comes back `continue` (queued or building),
   *  with what's needed to resume - and with `null` once the build reaches a
   *  terminal state (success, error, or trial_used). The caller persists
   *  this to localStorage; see resume above. */
  onPersist?: (state: ActiveBuildState | null) => void,
  /** Edit / staged-design options: `baseIfcUrl` makes this an in-place edit of
   *  that model (loaded into the build scene first); `stage` selects one step of
   *  the staged workflow; `projectBrief` is the original brief, for context. */
  extra?: { baseIfcUrl?: string; stage?: string; projectBrief?: string },
): Promise<MultiAgentResult> {
  const steps: string[] = [];
  const pushStep = (msg: string) => {
    onStep(msg);
    steps.push(msg);
  };

  const callEdge = async (funcName: string, body: any) => {
    const url = `${EDGE_PROXY_BASE}/${funcName}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`Error from ${funcName}: ${await res.text()}`);
    return res.json();
  };

  pushStep("🤖 InfraStudio Engine build starting...");

  try {
    let bimRes: any;
    let sessionId: string;
    if (resume) {
      // Skip straight to polling - the build itself was already started (and
      // may already be finished) by an earlier page load. mcpSessionId here
      // is just the opaque job id (see build_code's antigravity branch), not
      // a real MCP session, so nothing needs re-initializing.
      pushStep("🔄 Reconnecting to your build...");
      bimRes = { status: 'continue', continuation: resume.continuation };
      sessionId = resume.sessionId;
    } else {
      bimRes = await callEdge('agent-bim', {
        action: 'build_code',
        plan: {
          client_requirements: userMessage,
          images,
          base_ifc_url: extra?.baseIfcUrl,
          stage: extra?.stage,
          project_brief: extra?.projectBrief,
        },
        mcpSessionId: clientSessionId,
      });
      sessionId = bimRes.mcpSessionId || clientSessionId;
      if (bimRes.status === 'continue') onPersist?.({ continuation: bimRes.continuation, sessionId });
    }

    // Each poll paces itself server-side (~4-8s) and returns fast, so this
    // can afford a large pass budget - it now also covers time spent waiting
    // in the 3-slot queue (see antigravity_agent.ts), not just the build
    // itself, since a busy period can mean a real wait before a slot frees
    // up. Closing the tab doesn't lose the build either way: the on-box
    // script keeps running regardless, and onPersist lets a later page load
    // resume polling from here (see resume above).
    let continuePasses = 0;
    const maxContinuePasses = 800;
    while (bimRes.status === 'continue' && continuePasses < maxContinuePasses) {
      continuePasses++;
      if (bimRes.progress) pushStep(bimRes.progress);
      // A status check only reads, so it is safe to repeat. One dropped
      // connection must not fail the chat while the build carries on.
      for (let attempt = 1; ; attempt++) {
        try {
          bimRes = await callEdge('agent-bim', {
            action: 'build_code',
            plan: { client_requirements: userMessage, continuation: bimRes.continuation },
            mcpSessionId: sessionId,
          });
          break;
        } catch (err) {
          if (attempt >= 8) throw err;
          await new Promise((r) => setTimeout(r, attempt * 3000));
        }
      }
      sessionId = bimRes.mcpSessionId || sessionId;
      if (bimRes.status === 'continue') onPersist?.({ continuation: bimRes.continuation, sessionId });
    }

    if (bimRes.status === 'continue') {
      pushStep(`⚠️ Build still running after ${maxContinuePasses} checks - it may finish later; re-open this chat to check back.`);
      return { reply: "Build is still running in the background.", steps, mcp_session_id: sessionId };
    }
    onPersist?.(null);
    if (bimRes.status === 'error') {
      throw new Error(bimRes.error || 'Build failed.');
    }

    const partial = bimRes.partial === true;
    pushStep(partial ? "⚠️ Build stopped at its time limit." : "✅ Build complete.");
    const reply = partial
      ? `⚠️ This build ran out of time (30 minutes), so the model is unfinished${typeof bimRes.element_count === 'number' ? ` (${bimRes.element_count.toLocaleString()} elements so far)` : ''}. What is shown is only what was built before the limit. To finish it, ask for the next piece in this chat, for example "now add the seating bowl", then "now add the facade and roof". Each request builds on what is already there. Very large projects work best in several smaller steps.`
      : "Build complete. The model is ready.";
    if (onAssistantMessage) onAssistantMessage({ role: "assistant", content: reply });
    return { reply, ifc_url: bimRes.ifc_url, steps, mcp_session_id: sessionId, element_count: bimRes.element_count, file_size: bimRes.file_size, partial };
  } catch (err: any) {
    // Deliberately NOT clearing the persisted state here: this catch also
    // fires on a plain transient network error from one poll (a wifi blip,
    // Lambda cold start) - the on-box build keeps running either way, and
    // clearing state would strand it with no way to resume. Only an explicit
    // {status:'error'} from the server above (a real build failure) throws
    // after already having cleared it.
    pushStep(`💥 Build error: ${err.message}`);
    throw err;
  }
}

export async function runMultiAgentLoop(
  userMessage: string,
  previousMessages: any[],
  clientSessionId: string,
  onStep: (step: string) => void,
  onAssistantMessage?: (msg: any) => void,
  _onToolResult?: (msg: any) => void,
  selectedModel: string = 'kimi-k3'
): Promise<MultiAgentResult> {
  
  const steps: string[] = [];
  let ifc_url: string | undefined;
  let finalReply = "Done.";
  let sessionId = clientSessionId;

  const pushStep = (msg: string) => {
    onStep(msg);
    steps.push(msg);
  };

  pushStep("🚀 Starting Multi-Agent Orchestration...");

  const messages = [...previousMessages, { role: "user", content: userMessage }];

  const callEdge = async (funcName: string, body: any) => {
    const url = `${EDGE_PROXY_BASE}/${funcName}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`Error from ${funcName}: ${await res.text()}`);
    return res.json();
  };

  try {
    // 1. Interpreter
    pushStep("Interpreter Agent: Processing request...");
    const brief = await callEdge('agent-interpreter', { messages, sessionId, model: selectedModel });
    if (brief.intent === 'question' && brief.answer) {
      pushStep("Interpreter Agent: This is a question, so nothing will be built.");
      if (onAssistantMessage) onAssistantMessage({ role: "assistant", content: brief.answer });
      return { reply: brief.answer, steps, mcp_session_id: sessionId };
    }
    if (brief.needs_clarification) {
      const question = brief.clarifying_question || "Please describe the building or infrastructure you want, including scale and key spaces.";
      pushStep("Interpreter Agent: More design information is needed before modelling.");
      if (onAssistantMessage) onAssistantMessage({ role: "assistant", content: question });
      return { reply: question, steps, mcp_session_id: sessionId };
    }
    const structureCategory = brief.structure_category || "building";
    const isEdit = Boolean(brief.is_edit);
    pushStep(`Interpreter Agent: Classified as '${structureCategory}' structure (is_edit: ${isEdit}).`);
    
    // 2. Architect
    pushStep(`Architectural Agent: Planning layout with ${selectedModel} & Antigravity...`);
    const plan = await callEdge('agent-architect', { ...brief, client_requirements: userMessage, prompt: userMessage, model: selectedModel });

    // Force plan.is_edit if interpreter determined it is an edit
    if (isEdit) plan.is_edit = true;

    // 3. BIM Executor — branch based on edit vs new design
    const isNew = !plan.is_edit;

    // A new design must get a new MCP model. Reusing a session that previously
    // held another project mixes its geometry into the new IFC.
    if (isNew) {
      sessionId = '';
    }

    if (isNew && plan.layout_validation?.repairs?.length) {
      pushStep(`Architectural Agent: Spatial layout repaired — ${plan.layout_validation.repairs.join(' ')}`);
    }

    if (isNew) {
      // ═══ MONOLITHIC CODE EXECUTION (checkpointed across calls) ═══
      pushStep(`BIM Agent: Generating complete ${structureCategory} model via execute_ifc_code_tool...`);
      let bimRes = await callEdge('agent-bim', {
        action: 'build_code',
        plan: plan,
        mcpSessionId: sessionId,
        model: selectedModel
      });
      sessionId = bimRes.mcpSessionId;

      // A structure with enough components (a real bridge, a large building)
      // can need more real design time than fits in a single Lambda
      // invocation. The backend checkpoints cleanly and returns
      // status:"continue" with everything needed to resume - previously
      // this was never checked, so any build that didn't finish in one call
      // silently reported "ready" with no ifc_url and nothing on the scene.
      // Keep calling with the returned continuation until it actually finishes.
      let continuePasses = 0;
      const maxContinuePasses = 25;
      while (bimRes.status === 'continue' && continuePasses < maxContinuePasses) {
        continuePasses++;
        pushStep(`BIM Agent: ${bimRes.progress || 'Continuing generation...'} (pass ${continuePasses})`);
        bimRes = await callEdge('agent-bim', {
          action: 'build_code',
          plan: { ...plan, continuation: bimRes.continuation },
          mcpSessionId: sessionId,
          model: selectedModel
        });
        sessionId = bimRes.mcpSessionId;
      }
      if (bimRes.status === 'continue') {
        pushStep(`⚠️ Generation paused after ${maxContinuePasses} continuation passes without finishing - the structure may be unusually large.`);
      } else if (bimRes.status === 'error') {
        throw new Error(bimRes.error || 'BIM Agent failed to generate the model.');
      }
      ifc_url = bimRes.ifc_url;
    } else {
      // ═══ EDIT MODE (BUILD UPON ACTIVE MODEL - DO NOT INITIALIZE / ERASE) ═══
      pushStep(`BIM Agent: Modifying active model in session (Session: ${sessionId || 'new'})...`);

      // 1. Create any new storeys requested in the edit
      const editStoreys = plan.new_storeys || [];
      for (const storey of editStoreys) {
        pushStep(`BIM Agent: Adding new storey: ${storey.name}...`);
        const sRes = await callEdge('agent-bim', { action: 'create_storey', name: storey.name, elevation: storey.elevation || 0, mcpSessionId: sessionId });
        sessionId = sRes.mcpSessionId;
      }

      // 2. Build any new rooms requested in the edit onto the active model
      const editRooms = plan.new_rooms || [];
      if (editRooms.length > 0) {
        pushStep(`BIM Agent: Adding ${editRooms.length} new room(s) to existing structure...`);
        for (let i = 0; i < editRooms.length; i++) {
          const room = editRooms[i];
          pushStep(`BIM Agent: Building ${room.name || 'Room Extension'} (${i + 1}/${editRooms.length})...`);
          const rRes = await callEdge('agent-bim', {
            action: 'build_room',
            mcpSessionId: sessionId,
            storeyHeight: room.height || 3,
            room: room
          });
          sessionId = rRes.mcpSessionId;
        }

        // Deduplicate overlapping walls between new and existing rooms
        try {
          const dedupRes = await callEdge('agent-bim', { action: 'deduplicate_walls', mcpSessionId: sessionId });
          sessionId = dedupRes.mcpSessionId;
        } catch { /* non-fatal */ }
      }

      // 3. Execute dynamic modifications / tool calls for specific element edits (windows, doors, roofs, balconies, material styles)
      if (plan.target_actions?.length || plan.edit_instructions?.length || !editRooms.length) {
        pushStep("BIM Agent: Executing dynamic element modifications...");
        const bimRes = await callEdge('agent-bim', {
          action: 'dynamic_edit',
          plan: plan,
          mcpSessionId: sessionId
        });
        sessionId = bimRes.mcpSessionId;
      }

      // 4. Update material finishes
      if (plan.material_palette) {
        pushStep("BIM Agent: Updating material finishes...");
        const matRes = await callEdge('agent-bim', { action: 'apply_materials', mcpSessionId: sessionId });
        if (matRes?.mcpSessionId) sessionId = matRes.mcpSessionId;
      }

      // 5. Update or Change roof during edits if requested
      let editRoofType = plan.roof_type;
      if (editRoofType === undefined || editRoofType === null) {
        const match = plan.special_elements?.find((e: string) => /roof|gable|hip|flat/i.test(e));
        if (match) {
          if (/no roof|without roof|remove roof|none/i.test(match)) {
            editRoofType = "none";
          } else if (/gable/i.test(match)) {
            editRoofType = "gable";
          } else if (/hip/i.test(match)) {
            editRoofType = "hip";
          } else if (/flat/i.test(match)) {
            editRoofType = "flat";
          }
        }
      }

      if (editRoofType && editRoofType !== "none") {
        pushStep(`BIM Agent: Re-creating roof as: ${editRoofType}...`);
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, maxHeight = 3;
        // Bounding box over all rooms in edit storey plans or new rooms
        let allRooms = plan.new_rooms || [];
        if (plan.storey_plans) {
          allRooms = allRooms.concat(plan.storey_plans.flatMap((s: any) => s.rooms || []));
        }
        if (allRooms.length > 0) {
          for (const r of allRooms) {
            const [ox, oy] = r.origin || [0, 0, 0];
            const w = r.width || 4;
            const l = r.length || 4;
            minX = Math.min(minX, ox);
            minY = Math.min(minY, oy);
            maxX = Math.max(maxX, ox + w);
            maxY = Math.max(maxY, oy + l);
          }
        }
        if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 8; maxY = 8; }

        const bimRes = await callEdge('agent-bim', {
          action: 'create_roof',
          roof_type: editRoofType,
          bbox: { minX, minY, maxX, maxY, height: maxHeight },
          mcpSessionId: sessionId
        });
        if (bimRes?.mcpSessionId) sessionId = bimRes.mcpSessionId;
      } else if (editRoofType === "none") {
        pushStep("BIM Agent: Deleting existing roofs as requested...");
        try {
          await callEdge('agent-bim', {
            action: 'dynamic_edit',
            plan: { target_actions: [{ action: "delete_roof" }] },
            mcpSessionId: sessionId
          });
        } catch { /* optional */ }
      }

      // 6. Export final edited IFC model
      pushStep("BIM Agent: Exporting updated model...");
      const exportRes = await callEdge('agent-bim', { action: 'export', mcpSessionId: sessionId });
      ifc_url = exportRes.ifc_url;
      sessionId = exportRes.mcpSessionId;
    }

    // 4. Quality Reviewer
    pushStep("Reviewer Agent: Validating model quality...");
    let review = await callEdge('agent-reviewer', { mcpSessionId: sessionId, qualityRequirements: plan.quality_requirements, structureCategory });
    const maxQualityPasses = 3;
    for (let qualityPass = 1; review.status !== 'PASS' && review.retry_required && qualityPass <= maxQualityPasses; qualityPass++) {
      pushStep(`Reviewer Agent: Applying quality corrections (${qualityPass}/${maxQualityPasses})...`);
      const remediation = await callEdge('agent-bim', {
        action: 'dynamic_edit',
        mcpSessionId: sessionId,
        plan: {
          ...plan,
          review_required: true,
          review_issues: review.issues || [],
          quality_pass: qualityPass,
          target_actions: (review.fix_recommendations || []).map((instruction: string) => ({ action: 'quality_remediation', target: 'model', parameters: { instruction } }))
        }
      });
      sessionId = remediation.mcpSessionId || sessionId;
      if (remediation.ifc_url) ifc_url = remediation.ifc_url;
      pushStep('Reviewer Agent: Re-validating corrected model...');
      review = await callEdge('agent-reviewer', { mcpSessionId: sessionId, qualityRequirements: plan.quality_requirements, structureCategory });
    }
    
    if (review.status === "PASS") {
      pushStep("✅ Model passed quality review.");
    } else {
      pushStep(`❌ Quality Review Issues: ${review.issues?.join(', ')}`);
    }

    finalReply = review.status === "PASS"
      ? "Multi-Agent Generation Complete. The final model is ready."
      : `Model generated, but it did not pass quality review: ${(review.issues || ["unknown issue"]).join("; ")}.`;
    if (onAssistantMessage) {
      onAssistantMessage({ role: "assistant", content: finalReply });
    }

    return {
      reply: finalReply,
      ifc_url,
      steps,
      mcp_session_id: sessionId
    };

  } catch (err: any) {
    pushStep(`💥 Orchestration Error: ${err.message}`);
    throw err;
  }
}
