/**
 * Routes a new-build brief to the Antigravity CLI ("agy") - a real agentic
 * coding CLI driving Gemini 4 Argon High via the user's own Antigravity Pro
 * subscription - running headless on the EC2 MCP box via AWS SSM Run Command,
 * as an alternative to this pipeline's own direct-model orchestration and to
 * the (dormant) OpenHands/Token Harbor path in openhands_agent.ts.
 *
 * Unlike openhands_agent.ts's pollOpenHandsBuild (which blocks internally,
 * sleeping in 10s steps until its own deadline), pollAntigravityBuild does
 * exactly ONE GetCommandInvocation check per call and returns immediately -
 * SSM streams a running command's stdout into StandardOutputContent
 * progressively, before the command finishes, so a single check mid-run
 * already has real progress to show. The on-box script emits a
 * "PROGRESS:count=<n>" line to real stdout every ~10s while the agent works,
 * which this file greps out of that partial output. Returning fast (instead
 * of blocking) lets the caller's own continuation loop re-invoke every few
 * seconds and surface a fresh, live element count each time - this is what
 * actually produces "streaming" progress in the frontend, since the
 * frontend's continuation loop already renders whatever `progress` string
 * comes back on each pass.
 */
import { gzipSync } from "node:zlib";
import { SSMClient, SendCommandCommand, GetCommandInvocationCommand } from "@aws-sdk/client-ssm";
import { extractClashReport, type ClashReport } from "./clash_check.ts";
import { jevSafe, type ChoiceAnswer } from "./jev_client.ts";

const INSTANCE_ID = "i-00762ff3060cb9c47";
const REGION = "eu-north-1";
const AGY_MODEL = "gemini-4-neon-high";
const AGY_EFFORT = "high"; // carbon tops out at high; hydrogen and neon go to xhigh
// Short one-shot answers (chat questions, clarifying questions, Studio Ask).
// carbon-high thinks for 50-70 s, which hits the box timeout and returns
// nothing; carbon-medium answers in about 13 s.
const CLARIFY_MODEL = "gemini-4-carbon-medium";

// The box runs 3 fully isolated build slots (own Blender/MCP container each,
// see ec2/setup_mcp_slots.sh) so up to 3 builds can run at once without
// touching each other's IFC scene. A 4th+ concurrent build waits in a FIFO
// queue on the box itself (see buildScript's ticket/slot-lock logic) instead
// of every build serializing behind one global lock like before.
const STATUS_BUCKET = "infrastudio-ifc-models-377490275537";

const ssmClient = new SSMClient({ region: REGION });

function b64(s: string): string {
  return typeof Buffer !== "undefined" ? Buffer.from(s, "utf-8").toString("base64") : btoa(s);
}

export interface ReferenceImage {
  url: string;
  /** e.g. "floor plan", "aerial view", "hand sketch" - shown to Antigravity next to the file path so it knows what each image represents before reading it. */
  caption?: string;
}

function safeJobId(jobId: string): string {
  return jobId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "job";
}

function extForUrl(url: string): string {
  const clean = url.split("?")[0];
  const match = clean.match(/\.([a-zA-Z0-9]{2,5})$/);
  return match ? match[1].toLowerCase() : "jpg";
}

/** On-box directory a build's reference images are downloaded into - shared between the download script and the brief text so both agree on paths without a runtime round-trip. */
export function refImageDir(jobId: string): string {
  return `/root/agy_jobs/${safeJobId(jobId)}/images`;
}

export function refImagePath(jobId: string, index: number, url: string): string {
  return `${refImageDir(jobId)}/ref_${String(index + 1).padStart(2, "0")}.${extForUrl(url)}`;
}

/**
 * Shell lines that download every reference image to its predetermined
 * refImagePath before agy starts, so agy's workspace already has them by the
 * time it reads the brief's file-path references. Downloads over plain HTTP
 * from a public URL (Supabase Storage) rather than embedding image bytes in
 * the SSM command itself - SSM's command payload is far too small for real
 * image files (a single photo can already exceed it), the way it comfortably
 * fits the brief's own text.
 */
function buildImageFetchScript(jobId: string, images: ReferenceImage[]): string {
  if (!images.length) return "";
  const dir = refImageDir(jobId);
  const lines = [`mkdir -p ${dir}`];
  images.forEach((img, i) => {
    const path = refImagePath(jobId, i, img.url);
    const urlB64 = b64(img.url);
    lines.push(`curl -sL --max-time 30 -o "${path}" "$(echo ${urlB64} | base64 -d)" || echo "WARN: failed to download reference image ${i + 1}"`);
  });
  return lines.join("\n");
}

/**
 * Builds the on-box shell script for one build. The agy process itself is
 * backgrounded so this script can run a heartbeat loop alongside it that
 * polls get_scene_info and echoes progress to real stdout - the script only
 * exits (letting SSM mark the command Success) once agy itself has finished
 * and the final result has been parsed and printed as IFC_URL:/FILE_SIZE:/
 * ELEMENT_COUNT: markers, mirroring openhands_agent.ts's own marker
 * convention so the two engines can share a result-parsing shape later if
 * useful.
 *
 * Depends on infrastructure already set up once on this box this session:
 * the `agy` binary at ~/.local/bin, a login already exchanged for a Google
 * OAuth credential in gnome-keyring, and a persistent dbus session (env vars
 * in /root/dbus_env.sh) keeping that keyring unlocked and reachable. None of
 * that is created here - if the box is ever replaced/rebooted, that one-time
 * setup needs to be redone before this will work again.
 */
/**
 * Edit mode: shell lines that download the existing model and load it into THIS
 * slot's MCP scene (through the same sandboxed execute_ifc_code_tool every agent
 * uses - the IFC travels zlib+base64 inside the code string, then
 * ifcopenshell.file.from_string replaces the slot's active file) before agy
 * starts. A failure here ends the build with a clear error instead of letting
 * the agent "edit" an empty scene.
 */
function buildLoadBaseModelScript(safeId: string, baseIfcUrl: string): string {
  return `
# ── Edit mode: load the existing model into this slot's scene ──────────────
BASE_FILE=/root/agy_jobs/base_${safeId}.ifc
if ! curl -sfL --max-time 240 -o "$BASE_FILE" "$(echo ${b64(baseIfcUrl)} | base64 -d)"; then
  write_status '{"status":"error","error":"Could not download the existing model to edit."}'
  exit 1
fi
cat > /root/agy_jobs/load_${safeId}.py <<'PYLOAD'
import base64, json, os, sys, urllib.request, zlib
port = os.environ["SLOT_PORT"]
def call(name, args):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}).encode()
    req = urllib.request.Request("http://127.0.0.1:%s/mcp" % port, data=body, headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    with urllib.request.urlopen(req, timeout=240) as r:
        return json.loads(r.read().decode())
data = open(sys.argv[1], "rb").read()
packed = base64.b64encode(zlib.compress(data, 6)).decode()
code = (
    "import base64, zlib\\n"
    "txt = zlib.decompress(base64.b64decode('" + packed + "')).decode('utf-8', 'replace')\\n"
    "ifc = ifcopenshell.file.from_string(txt)\\n"
    "mod = __import__(get_ifc_file.__module__, fromlist=['_ACTIVE_IFC_FILE'])\\n"
    "mod._ACTIVE_IFC_FILE = ifc\\n"
    "print('loaded', len(ifc.by_type('IfcProduct')), 'products', ifc.schema)\\n"
)
res = call("execute_ifc_code_tool", {"code": code})
def first_text(content):
    # Slots 2 and 3 wrap the reply in an extra list, so look through nested lists.
    for it in content:
        if isinstance(it, list):
            t = first_text(it)
            if t is not None:
                return t
        elif isinstance(it, dict) and "text" in it:
            return it["text"]
    return None
text = first_text(res["result"]["content"])
parsed = json.loads(text)
if parsed.get("status") != "success":
    print(text[:600])
    sys.exit(1)
print((parsed.get("output") or "").strip())
PYLOAD
python3 /root/agy_jobs/load_${safeId}.py "$BASE_FILE" > /root/agy_jobs/baseinfo_${safeId}.txt 2>&1
LOAD_RC=$?
cat /root/agy_jobs/baseinfo_${safeId}.txt
if [ "$LOAD_RC" -ne 0 ]; then
  write_status '{"status":"error","error":"Could not load the existing model into the build scene."}'
  exit 1
fi
rm -f "$BASE_FILE"
`;
}

/**
 * Shell lines that wait for THIS slot's engine and reset its scene to a fresh, empty IFC4 project
 * before agy starts, so nothing from the slot's previous build can leak into the new model.
 * Edit builds then load their own model over it.
 */
function buildResetSceneScript(): string {
  return `
# ── New build: start this slot from an empty project ───────────────────────
RESET_OK=0
for ATTEMPT in $(seq 1 40); do
  if curl -s -m 90 -X POST "http://127.0.0.1:$SLOT_PORT/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"initialize_project","arguments":{"project_name":"InfraStudio Model"}}}' | grep -q 'Successfully initialized'; then
    RESET_OK=1
    break
  fi
  sleep 3
done
if [ "$RESET_OK" -ne 1 ]; then
  write_status '{"status":"error","error":"Could not prepare an empty scene for this build."}'
  exit 1
fi
`;
}

function buildScript(brief: string, jobId: string, images: ReferenceImage[] = [], baseIfcUrl?: string): string {
  const safeId = safeJobId(jobId);
  const briefB64 = b64(brief);
  const imageFetch = buildImageFetchScript(jobId, images);
  // Every build starts from an empty project: relying on the agent to call initialize_project let a
  // cheaper model skip it, so a "wall" came back inside the previous build's shed. The reset also
  // retries until the freshly restarted engine answers, so edit builds need it too - loading the
  // existing model straight after the restart failed with "connection reset by peer".
  const loadBaseModel = buildResetSceneScript() + (baseIfcUrl ? buildLoadBaseModelScript(safeId, baseIfcUrl) : "");
  const addDirFlag = images.length ? `--add-dir ${refImageDir(jobId)}` : "";
  const inner = `#!/bin/bash
export HOME=/root
export PATH="$HOME/.local/bin:$PATH"
source /root/dbus_env.sh
mkdir -p /root/agy_jobs /root/agy_jobs/queue

# Single status channel the Lambda poller reads over plain HTTPS (it cannot
# reach this box's private ports, and SSM's own stdout never streams mid-
# command - confirmed: StandardOutputContent stays empty until Success). Every
# phase of this build (queued/building/done/error) is pushed here so the
# poller has one place to check regardless of which slot ends up running it.
STATUS_KEY="builds/${safeId}/status.json"
write_status() {
  echo "$1" > /tmp/status_${safeId}.json
  aws s3 cp /tmp/status_${safeId}.json "s3://${STATUS_BUCKET}/$STATUS_KEY" --region ${REGION} --content-type application/json >/dev/null 2>&1
}
# "starting", NOT "queued": this write happens before the build has even tried to
# grab a slot, so calling it queued told visitors "high demand - you're #1 in line"
# for the first second or two of EVERY build, even with all 3 slots idle (reported
# live). Only the slot-wait loop below writes a real queued status.
write_status '{"status":"starting"}'

${imageFetch}

echo "${briefB64}" | base64 -d > /root/agy_jobs/task_${safeId}.txt
BRIEF=$(cat /root/agy_jobs/task_${safeId}.txt)

# ── 3-slot queue ────────────────────────────────────────────────────────────
# The box runs 3 fully separate MCP containers (own Blender, own IFC scene -
# see ec2/setup_mcp_slots.sh), one per slot. A build takes whichever slot's
# lock it can grab; if all 3 are held it waits its turn in arrival order. This
# replaces the old single global flock, which made every build wait no matter
# how much spare capacity the box actually had.
exec 209>>/root/agy_jobs/ticket.lock
flock 209
TICKET=$(( $(cat /root/agy_jobs/ticket_counter 2>/dev/null || echo 0) + 1 ))
echo $TICKET > /root/agy_jobs/ticket_counter
flock -u 209
# Each waiter holds a lock on its own queue file, so a file nobody holds belongs
# to a script that died and must not block the line.
exec 214>"/root/agy_jobs/queue/${safeId}.$TICKET"
flock 214

exec 211>/root/agy_jobs/slot1.lock
exec 212>/root/agy_jobs/slot2.lock
exec 213>/root/agy_jobs/slot3.lock

SLOT=0
while [ "$SLOT" -eq 0 ]; do
  AHEAD=0
  for f in /root/agy_jobs/queue/*; do
    [ -e "$f" ] || continue
    n=\${f##*.}
    [ "$n" -lt "$TICKET" ] 2>/dev/null || continue
    if flock -n "$f" true; then rm -f "$f"; else AHEAD=$((AHEAD+1)); fi
  done
  # Only the front of the line may take a slot, so nobody is overtaken.
  if [ "$AHEAD" -eq 0 ]; then
    if flock -n 211; then SLOT=1
    elif flock -n 212; then SLOT=2
    elif flock -n 213; then SLOT=3
    fi
  fi
  if [ "$SLOT" -eq 0 ]; then
    write_status "{\\"status\\":\\"queued\\",\\"position\\":$((AHEAD+1))}"
    sleep 4
  fi
done
rm -f "/root/agy_jobs/queue/${safeId}.$TICKET"
exec 214>&-

case $SLOT in
  1) AGY_HOME=/root ;;
  2) AGY_HOME=/root/slots/home2 ;;
  3) AGY_HOME=/root/slots/home3 ;;
esac
# Without this file beside it, agy treats the shared login as signed out.
if [ "$SLOT" -gt 1 ]; then ln -sfn /root/.gemini/antigravity-unified-session "$AGY_HOME/.gemini/antigravity-unified-session"; fi
CONTAINER=infrastudio-mcp
[ "$SLOT" -gt 1 ] && CONTAINER=infrastudio-mcp-$SLOT
SLOT_PORT=$((7999 + SLOT))
export SLOT_PORT
write_status "{\\"status\\":\\"building\\",\\"slot\\":$SLOT,\\"elementCount\\":0}"

# A fresh Blender for every build: nothing from the previous user (objects, Python
# variables, memory growth) can reach this one. Takes about 15 seconds.
docker restart -t 5 $CONTAINER >/dev/null 2>&1 || echo "WARN: could not restart $CONTAINER"

${loadBaseModel}
# Heartbeat: reads the live element count from THIS slot's own MCP server
# (127.0.0.1 only, never crosses slots) and republishes it to S3 every ~6s so
# the poller can show live progress. Killed once agy itself finishes.
#
# The count comes from the active IFC file the agent builds into, not from
# get_scene_info. get_scene_info counts Blender objects, and the new-build reset
# does not clear those, so it stayed frozen at the previous model's total.
COUNT_REQ='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute_ifc_code_tool","arguments":{"code":"print(\\"ELEMS=\\" + str(len(get_ifc_file().by_type(\\"IfcElement\\"))))"}}}'
# Fingerprint of the scene's data, to tell whether an edit changed anything at all.
FP_REQ='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute_ifc_code_tool","arguments":{"code":"import hashlib; print(\\"FP=\\" + hashlib.sha1(get_ifc_file().to_string().split(\\"DATA;\\", 1)[-1].encode()).hexdigest())"}}}'
scene_fingerprint() {
  curl -s -m 60 -X POST "http://127.0.0.1:$SLOT_PORT/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$FP_REQ" 2>/dev/null | grep -oE 'FP=[0-9a-f]{40}' | head -1
}
BASE_FP=""
${baseIfcUrl ? "BASE_FP=$(scene_fingerprint)" : ""}
unchanged_edit() { [ -n "$BASE_FP" ] && [ "$(scene_fingerprint)" = "$BASE_FP" ]; }
(
  while true; do
    CNT=$(curl -s -m 8 -X POST "http://127.0.0.1:$SLOT_PORT/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$COUNT_REQ" 2>/dev/null | grep -o 'ELEMS=[0-9]*' | grep -o '[0-9]*$' | head -1)
    if [ -n "$CNT" ]; then write_status "{\\"status\\":\\"building\\",\\"slot\\":$SLOT,\\"elementCount\\":$CNT}"; fi
    sleep 6
  done
) 211>&- 212>&- 213>&- &
HEARTBEAT_PID=$!
# If this script is stopped early, the heartbeat must not outlive it.
trap 'kill $HEARTBEAT_PID 2>/dev/null' EXIT

setsid nohup env HOME=$AGY_HOME agy --model ${AGY_MODEL} --effort ${AGY_EFFORT} -p "$BRIEF" --dangerously-skip-permissions ${addDirFlag} --output-format json --print-timeout 30m > /root/agy_jobs/${safeId}.log 2>&1 < /dev/null 211>&- 212>&- 213>&- &
AGY_PID=$!
wait $AGY_PID

# agy sometimes ends its turn after writing its plan, with nothing built. It still reports
# SUCCESS, so resume that same conversation once: when a new build is still empty, or when an
# edit has left the loaded model exactly as it was.
ELEMS=$(curl -s -m 20 -X POST "http://127.0.0.1:$SLOT_PORT/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$COUNT_REQ" 2>/dev/null | grep -o 'ELEMS=[0-9]*' | grep -o '[0-9]*$' | head -1)
RESUME_MSG=""
if [ "$ELEMS" = "0" ]; then
  RESUME_MSG="You stopped before creating any geometry: the model is still empty. Continue now. Build everything in your checklist with the tools, then verify and export as instructed. Do not end your turn after only describing what you will do."
elif unchanged_edit; then
  RESUME_MSG="You stopped before changing anything: the model is exactly as it was loaded. Continue now. Make the requested change with the tools, then verify and export as instructed. Do not end your turn after only describing what you will do."
fi
if [ -n "$RESUME_MSG" ]; then
  CONV=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("" if str(d.get("status","")).upper()=="ERROR" else d.get("conversation_id",""))' /root/agy_jobs/${safeId}.log 2>/dev/null)
  if [ -n "$CONV" ]; then
    echo "RESUMING_UNFINISHED_BUILD:$CONV"
    env HOME=$AGY_HOME agy --conversation "$CONV" --model ${AGY_MODEL} --effort ${AGY_EFFORT} -p "$RESUME_MSG" --dangerously-skip-permissions ${addDirFlag} --output-format json --print-timeout 30m > /root/agy_jobs/${safeId}.resume.log 2>&1 < /dev/null 211>&- 212>&- 213>&-
    if [ -s /root/agy_jobs/${safeId}.resume.log ]; then cp /root/agy_jobs/${safeId}.resume.log /root/agy_jobs/${safeId}.log; fi
  fi
fi
kill $HEARTBEAT_PID 2>/dev/null
export EDIT_UNCHANGED=0
if unchanged_edit; then EDIT_UNCHANGED=1; fi

cat > /root/agy_jobs/parse_${safeId}.py <<'PYEOF'
import json, os, re, subprocess, time
import urllib.request as _ur
STATUS_BUCKET = "${STATUS_BUCKET}"
STATUS_KEY = "builds/${safeId}/status.json"

def push_status(obj):
    try:
        subprocess.run(
            ["aws", "s3", "cp", "-", f"s3://{STATUS_BUCKET}/{STATUS_KEY}", "--region", "${REGION}", "--content-type", "application/json"],
            input=json.dumps(obj).encode(), capture_output=True,
        )
    except Exception:
        pass

# Authoritative element count, straight from this slot's own MCP server (same
# call the heartbeat used during the build) - a real number regardless of how
# agy happened to phrase its own text summary. Preferred over the regex below,
# which only exists as a fallback for when this call fails.
def final_element_count():
    port = os.environ.get("SLOT_PORT")
    if not port:
        return None
    try:
        req = _ur.Request(
            f"http://127.0.0.1:{port}/mcp",
            data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "execute_ifc_code_tool", "arguments": {"code": "print('ELEMS=' + str(len(get_ifc_file().by_type('IfcElement'))))"}}}).encode(),
            headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
        )
        with _ur.urlopen(req, timeout=20) as resp:
            body = json.loads(resp.read().decode())
        # Counts the active IFC file, not Blender objects (get_scene_info goes stale
        # after the new-build reset and reports the previous model's total).
        for item in _flat(body.get("result", {}).get("content", []) or []):
            if isinstance(item, dict) and "text" in item:
                found = re.search(r'ELEMS=(\\d+)', item["text"])
                if found:
                    return int(found.group(1))
    except Exception:
        pass
    return None

# Slots 2 and 3 wrap MCP replies in an extra list; flatten so every slot parses alike.
def _flat(items):
    for it in items:
        if isinstance(it, list):
            yield from _flat(it)
        else:
            yield it

# Authoritative file size, straight off the object actually sitting in S3 -
# real bytes, not agy's own text description of them. Only callable once the
# unique-key copy below has succeeded.
def s3_object_size(bucket, key):
    try:
        r = subprocess.run(["aws", "s3api", "head-object", "--bucket", bucket, "--key", key, "--region", "${REGION}"], capture_output=True, text=True)
        if r.returncode == 0:
            return json.loads(r.stdout).get("ContentLength")
    except Exception:
        pass
    return None

with open('/root/agy_jobs/${safeId}.log') as f:
    content = f.read()
data = {}
try:
    data = json.loads(content)
    resp = data.get('response', '') or data.get('error', '') or content
except Exception:
    resp = content
# agy reports status ERROR when it hit the time limit or crashed. Whatever scene the
# slot holds then is partial, so it must not be shown as a finished build.
agy_failed = isinstance(data, dict) and str(data.get('status', '')).upper() == 'ERROR'

# The engine account has a usage quota. Once it is spent the build ends with nothing
# made, and "send it again" would be the wrong advice.
quota_msg = None
if 'Individual quota reached' in content or 'RESOURCE_EXHAUSTED' in content:
    _q = re.search(r'Resets in (\\d+h)?(\\d+m)?', content)
    _wait = ' '.join(x for x in _q.groups() if x) if _q else ''
    quota_msg = 'InfraStudio Engine has reached its usage limit. Please try again ' + (f'in about {_wait}.' if _wait else 'later.')

url_match = re.search(r'https://\\S+\\.ifc\\S*', resp)
# The agent sometimes finishes its work and exports but forgets to quote the model
# link in its final message (seen on edits), which used to turn a good build into an
# error. The link isn't needed from the agent: ask this slot's MCP server to export
# the current scene and read file_url from its JSON reply.
if not url_match:
    try:
        _port = os.environ.get("SLOT_PORT")
        _req = _ur.Request(
            f"http://127.0.0.1:{_port}/mcp",
            data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "export_ifc", "arguments": {}}}).encode(),
            headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
        )
        with _ur.urlopen(_req, timeout=120) as _resp:
            _body = json.loads(_resp.read().decode())
        for _item in _flat(_body.get("result", {}).get("content", []) or []):
            if isinstance(_item, dict) and "text" in _item:
                _fu = json.loads(_item["text"]).get("file_url")
                if _fu:
                    resp = resp + "\\n" + _fu
        url_match = re.search(r'https://\\S+\\.ifc\\S*', resp)
    except Exception:
        pass
size_match = re.search(r'([\\d,]+)\\s*bytes', resp)
count_match = re.search(r'[Tt]otal[^:]*:\\s*\\**\\s*([\\d,]+)', resp)
# CLASH_REPORT:{...} is printed by the clash-check code agy runs and ends up
# embedded somewhere in its own prose response (e.g. inside a \`\`\`json fence),
# not necessarily at the end - confirmed live. A real report nests objects
# inside clash_types/worst, so a non-greedy regex up to the first '}' would
# truncate it there; json.JSONDecoder.raw_decode consumes exactly one valid
# JSON value from a given start position regardless of nesting, which a regex
# can't do correctly for arbitrarily nested braces. Takes the LAST marker in
# case agy quotes it more than once in its own summary.
clash_json = None
_dec = json.JSONDecoder()
for _m in re.finditer(r'CLASH_REPORT:', resp):
    try:
        _obj, _ = _dec.raw_decode(resp, _m.end())
        clash_json = _obj
    except Exception:
        pass
if clash_json is not None:
    print(f'CLASH_REPORT:{json.dumps(clash_json)}')
if url_match:
    url = url_match.group(0).rstrip(').,"\\'')
    # The MCP server exports every build to ONE shared S3 key per slot (its
    # path is md5 of a constant session id, or a fixed slot key for slots
    # 2/3), so a saved link would show whichever build in that slot exported
    # last. Copy this build's file to a key unique to this job while still
    # holding the slot lock (nobody else can have exported in this slot in
    # between), and hand back that link instead. Falls back to the shared
    # link only if the copy fails.
    final_url = url
    authoritative_size = None
    copy_ok = False
    m = re.match(r'https://([^.]+)\\.s3[.\\w-]*\\.amazonaws\\.com/([^?]+)', url)
    if m:
        bucket, shared_key = m.group(1), m.group(2)
        unique_key = 'models/${safeId}/model.ifc'
        # A single failed copy used to leave the job pointing at the shared key, which
        # the next build in this slot then overwrote. Retry before giving up.
        r = None
        for _try in range(4):
            r = subprocess.run(['aws', 's3', 'cp', f's3://{bucket}/{shared_key}', f's3://{bucket}/{unique_key}', '--copy-props', 'none', '--region', '${REGION}'], capture_output=True, text=True)
            if r.returncode == 0:
                break
            print(f'COPY_RETRY:{_try + 1}:{(r.stderr or "")[-200:]}')
            time.sleep(3)
        if r is None or r.returncode != 0:
            # Last resort: stream the object through this box. It needs only read and write on
            # the two keys, and checks the size afterwards. Never hand the chat the shared key if
            # this can be avoided: the next build in this slot overwrites it.
            try:
                r = subprocess.run(['bash', '-c', f'set -o pipefail; aws s3 cp s3://{bucket}/{shared_key} - --region ${REGION} | aws s3 cp - s3://{bucket}/{unique_key} --region ${REGION}'], capture_output=True, text=True, timeout=900)
                if r.returncode == 0 and s3_object_size(bucket, unique_key) != s3_object_size(bucket, shared_key):
                    r.returncode = 1
            except Exception as _stream_err:
                print(f'COPY_STREAM_FAILED:{_stream_err}')
        if r is not None and r.returncode == 0:
            copy_ok = True
            final_url = f'https://{bucket}.s3.${REGION}.amazonaws.com/{unique_key}?t={int(time.time())}'
            authoritative_size = s3_object_size(bucket, unique_key)
            # A gzip copy next to the model. IFC text shrinks about 10 times, which is
            # most of the load time on a slow connection. Best effort: the viewer falls
            # back to the plain file when this is missing.
            try:
                subprocess.run(
                    f'aws s3 cp s3://{bucket}/{unique_key} - --region ${REGION} | gzip -6 | aws s3 cp - s3://{bucket}/{unique_key}.gz --region ${REGION} --content-type application/gzip',
                    shell=True, capture_output=True, text=True, timeout=180,
                )
            except Exception as _gz_err:
                print(f'GZIP_SKIPPED:{_gz_err}')
    final_count = final_element_count()
    if final_count is None and count_match:
        final_count = int(count_match.group(1).replace(",", ""))
    final_size = authoritative_size
    if final_size is None and size_match:
        final_size = int(size_match.group(1).replace(",", ""))
    # An edit must never replace a model with an empty or gutted one. The base model's product
    # count was printed when it was loaded into the scene.
    base_products = None
    try:
        _bi = open('/root/agy_jobs/baseinfo_${safeId}.txt').read()
        _bm = re.search(r'loaded (\\d+) products', _bi)
        if _bm:
            base_products = int(_bm.group(1))
    except Exception:
        pass
    gutted = (final_count is not None and final_count == 0) or (
        base_products is not None and base_products >= 50 and (final_count is None or final_count < base_products * 0.2))
    unchanged = os.environ.get("EDIT_UNCHANGED") == "1"
    if quota_msg and (gutted or unchanged or not final_count):
        print(f'BUILD_ERROR:{quota_msg}')
        push_status({"status": "error", "error": quota_msg})
    elif gutted:
        err = "${baseIfcUrl ? "The edit did not work: the model came back empty or mostly missing, so your existing model was left exactly as it was. Please send the request again." : "The build did not finish: the model came back empty, so nothing was saved. Please send the request again."}"
        print(f'BUILD_ERROR:{err}')
        push_status({"status": "error", "error": err})
    elif unchanged:
        err = "The edit did not change anything, so your existing model was left exactly as it was. Please send the request again."
        print(f'BUILD_ERROR:{err}')
        push_status({"status": "error", "error": err})
    elif m and not copy_ok:
        # Never hand a chat the shared slot key: the next build in this slot overwrites it,
        # and the chat would then show someone else's model.
        err = "The model was built but could not be saved to its own safe location, so it was not attached to your chat. Please run the request again."
        print(f'BUILD_ERROR:{err}')
        push_status({"status": "error", "error": err})
    elif agy_failed and (final_count is None or final_count < 20):
        err = "The build ran out of time before the model was ready. Try a smaller request, or build it in steps."
        print(f'BUILD_ERROR:{err}')
        push_status({"status": "error", "error": err})
    else:
        print(f'IFC_URL:{final_url}')
        if final_size is not None:
            print(f'FILE_SIZE:{final_size}')
        if final_count is not None:
            print(f'ELEMENT_COUNT:{final_count}')
        # A run cut off by the time limit still leaves a usable partial model, but it must
        # not be presented as finished.
        if agy_failed:
            print('PARTIAL:1')
        push_status({
            "status": "done",
            "ifcUrl": final_url,
            "fileSize": final_size,
            "elementCount": final_count,
            "clashReport": clash_json,
            "partial": bool(agy_failed),
        })
else:
    err = quota_msg or resp[-500:]
    print(f'BUILD_ERROR:{err}')
    push_status({"status": "error", "error": err})
PYEOF
python3 /root/agy_jobs/parse_${safeId}.py
`;
  return `echo ${b64(inner)} | base64 -d > /tmp/run_agy_${safeId}.sh && bash /tmp/run_agy_${safeId}.sh`;
}

export async function startAntigravityBuild(brief: string, jobId: string, images: ReferenceImage[] = [], opts: { baseIfcUrl?: string } = {}): Promise<string> {
  if (!brief || !brief.trim()) throw new Error("startAntigravityBuild: empty brief");
  const script = buildScript(brief, jobId, images, opts.baseIfcUrl);
  const res = await ssmClient.send(new SendCommandCommand({
    InstanceIds: [INSTANCE_ID],
    DocumentName: "AWS-RunShellScript",
    Parameters: { commands: [script], executionTimeout: ["14400"] }, // queue wait + build + one resume
    TimeoutSeconds: 4500, // 75 min ceiling - up to 35 min waiting on the build lock, then the 30m --print-timeout, plus export overhead
  }));
  const commandId = res.Command?.CommandId;
  if (!commandId) throw new Error("startAntigravityBuild: SendCommand returned no CommandId");
  console.log(`[antigravity_agent] Started build jobId=${jobId} ssmCommandId=${commandId}`);
  return commandId;
}

interface BuildStatus {
  status?: "queued" | "building" | "done" | "error";
  position?: number;
  slot?: number;
  elementCount?: number;
  ifcUrl?: string;
  fileSize?: number;
  clashReport?: ClashReport;
  /** The agent hit its time limit, so the model is unfinished. */
  partial?: boolean;
  error?: string;
}

/**
 * Reads this build's own status.json off S3 - the one channel that works
 * regardless of which of the 3 slots ends up running it, and regardless of
 * whether the build is still queued (see buildScript's write_status calls).
 * Public bucket, so a plain fetch works from Lambda with no AWS credentials;
 * 404 just means the on-box script hasn't written anything yet (command still
 * propagating to the instance), not an error.
 */
async function fetchBuildStatus(jobId: string): Promise<BuildStatus | undefined> {
  try {
    const safeId = safeJobId(jobId);
    const url = `https://${STATUS_BUCKET}.s3.${REGION}.amazonaws.com/builds/${safeId}/status.json?t=${Date.now()}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

export interface AntigravityPollResult {
  done: boolean;
  ifcUrl?: string;
  fileSize?: number;
  elementCount?: number;
  /** True when the build was cut off by the time limit and the model is unfinished. */
  partial?: boolean;
  error?: string;
  progressMessage?: string;
  /** Position in the on-box queue (1 = next up) while every slot is busy.
   *  Undefined once the build has actually started (status moves to
   *  "building"). The frontend uses this to show a "you can close this tab"
   *  banner instead of the usual build-progress text. */
  queuePosition?: number;
  /** Raw geometric clash report Antigravity printed before exporting, if the
   *  brief asked it to run one (see clash_check.ts). Undefined if it never
   *  ran or printed nothing parseable - never treated as a failure either way. */
  clashReport?: ClashReport;
  /** Jev's severity triage of clashReport, if JEV_API_KEY is configured. A
   *  MAJOR_REGENERATE action is acted on by the caller (agent-bim/index.ts) -
   *  it triggers one targeted repair pass rather than just being logged. */
  clashVerdict?: { action: string; confidence: number };
}

/** Turns a raw (and potentially long) clash list into a short severity verdict
 *  Jev can reason about, without exceeding its ~32k token state+question cap
 *  and without burning tokens on trivial low-depth overlaps that don't matter.
 *  Never throws - see jevSafe. */
async function triageClashReport(report: ClashReport): Promise<{ action: string; confidence: number } | undefined> {
  if (report.clashes_found === 0) return undefined;
  const state = {
    elements_checked: report.elements_checked,
    clashes_found: report.clashes_found,
    // clash_types (counts per pair of classes) matters more here than the raw
    // list: a bounding-box check on diagonal/radial members (bracing,
    // diagrids, trusses) produces many geometrically-expected overlaps
    // between the SAME two classes at a similar depth, because an
    // axis-aligned box around a thin diagonal member is much bigger than the
    // member itself - confirmed against a real diagrid structure (1,560
    // flagged, ~99% one class-pair around convergence points, not real
    // problems). One class-pair dominating the count is a signal to weigh
    // that pattern down, not a signal of 1,560 real problems.
    clash_types: report.clash_types,
    worst_clashes: report.worst.slice(0, 20),
  };
  const answers = await jevSafe(state, {
    verdict: {
      type: "choice",
      instructions: "Given this geometric clash report from a just-built IFC building model, how severe is the situation overall? Note: a bounding-box check flags many expected overlaps between diagonal/radial structural members (bracing, diagrids, trusses) even when the members themselves don't truly intersect - if clash_types shows one class-pair accounting for most of clashes_found at a similar depth, that is very likely this pattern, not real problems, and should weigh toward PASS. Weigh toward MAJOR_REGENERATE only when the report shows real structural-type clashes (e.g. a beam or column driven through a wall/slab) that aren't explained by one repeated diagonal-member pattern.",
      criteria: {
        PASS: "No clashes worth caring about at this modelling scale - trivial/shallow overlaps, or dominated by one repeated diagonal-member bounding-box pattern",
        MINOR_AUTO_FIX: "A handful of real, distinct clashes outside any repeated pattern - worth noting, not worth rejecting the model",
        MAJOR_REGENERATE: "Deep structural clashes (e.g. a beam or column driven through a wall/slab) that are NOT explained by a single repeated diagonal-member class-pair, suggesting a genuine modelling error",
      },
    },
  });
  if (!answers || answers.verdict.type !== "choice") return undefined;
  const a = answers.verdict as ChoiceAnswer;
  return { action: a.choice, confidence: a.confidence };
}

/**
 * One-shot status check - does not block/sleep internally (unlike
 * pollOpenHandsBuild). Callers loop this from outside (e.g. the frontend's
 * own continuation loop, or a short server-side delay before returning) so
 * progress can be surfaced on every round-trip rather than only once per
 * multi-minute Lambda invocation.
 *
 * Primary source is this build's own S3 status.json (see fetchBuildStatus) -
 * the only channel that works while the build is still queued (SSM hasn't
 * even acquired a slot yet) and regardless of which of the 3 slots it lands
 * in (only slot 1's MCP port is public). Falls through to the original
 * SSM-invocation/marker-parsing logic only when status.json hasn't appeared
 * yet or the on-box script crashed before ever writing to it - so a genuinely
 * wedged build still surfaces a real error instead of polling forever.
 */
export async function pollAntigravityBuild(commandId: string, jobId?: string): Promise<AntigravityPollResult> {
  if (jobId) {
    const s3Status = await fetchBuildStatus(jobId);
    if (s3Status?.status === "queued") {
      const position = s3Status.position ?? 1;
      // Same ~8s pacing the old SSM-fallback path always had - status.json
      // reads are fast (a plain HTTPS GET, no SSM round trip), so without
      // this delay the frontend's poll loop races through its whole pass
      // budget in well under a minute instead of the ~30min+ it's sized
      // for, and gives up on a build that's still perfectly healthy
      // (confirmed live: a real user's build finished successfully on the
      // box, but the frontend had already reported "still running in the
      // background" and stopped polling before that happened).
      await new Promise((r) => setTimeout(r, 8000));
      return {
        done: false,
        queuePosition: position,
        progressMessage: `🕒 High demand — you're #${position} in line. Your build starts automatically; feel free to close this tab and check back later.`,
      };
    }
    if (s3Status?.status === "building") {
      const count = s3Status.elementCount;
      // typeof check, not truthy - a genuine 0 (agy has grabbed its slot and
      // is running, just hasn't created anything yet) must still say
      // "Building...", not fall back to "Build starting..." as if no slot
      // had been claimed at all.
      await new Promise((r) => setTimeout(r, 8000));
      return {
        done: false,
        elementCount: count,
        progressMessage: typeof count === "number" ? `Building... ${count.toLocaleString()} elements created so far` : "Build starting...",
      };
    }
    if (s3Status?.status === "done" && s3Status.ifcUrl) {
      const clashVerdict = s3Status.clashReport ? await triageClashReport(s3Status.clashReport) : undefined;
      return {
        done: true,
        ifcUrl: s3Status.ifcUrl,
        fileSize: s3Status.fileSize,
        elementCount: s3Status.elementCount,
        partial: s3Status.partial === true,
        clashReport: s3Status.clashReport,
        clashVerdict,
      };
    }
    if (s3Status?.status === "error") {
      return { done: true, error: (s3Status.error || "Build failed.").slice(0, 500) };
    }
    // No status.json yet - command may still be propagating to the instance,
    // or (rarely) this is an older continuation from before this channel
    // existed. Fall through to the SSM-based check below.
  }

  try {
    const res = await ssmClient.send(new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: INSTANCE_ID }));
    const status = res.Status;
    const out = res.StandardOutputContent || "";

    if (status === "Success") {
      const urlMatch = out.match(/IFC_URL:(\S+)/);
      if (urlMatch) {
        const sizeMatch = out.match(/FILE_SIZE:(\d+)/);
        const countMatch = out.match(/ELEMENT_COUNT:(\d+)/);
        const clashReport = extractClashReport(out) ?? undefined;
        // This poll always returns done:true here regardless of the verdict -
        // acting on MAJOR_REGENERATE (starting a repair pass) is the caller's
        // job (agent-bim/index.ts), since that's where build briefs already
        // live and where the one-attempt cap is tracked via the continuation.
        const clashVerdict = clashReport ? await triageClashReport(clashReport) : undefined;
        if (clashReport) {
          console.log(`[jev] clash triage: ${clashReport.clashes_found} clash(es) among ${clashReport.elements_checked} checked -> ${clashVerdict ? `${clashVerdict.action} (${clashVerdict.confidence.toFixed(2)})` : "no verdict (Jev unavailable)"}`);
        }
        return {
          done: true,
          ifcUrl: urlMatch[1],
          fileSize: sizeMatch ? Number(sizeMatch[1]) : undefined,
          elementCount: countMatch ? Number(countMatch[1]) : undefined,
          partial: /PARTIAL:1/.test(out),
          clashReport,
          clashVerdict,
        };
      }
      const errMatch = out.match(/BUILD_ERROR:([\s\S]*)/);
      return { done: true, error: errMatch ? errMatch[1].trim().slice(0, 500) : "Build finished but produced no IFC URL and no error marker." };
    }

    if (status === "Failed" || status === "Cancelled" || status === "TimedOut") {
      const errText = res.StandardErrorContent || out || `Build process ended with status ${status}`;
      return { done: true, error: `Build ${status}: ${errText.slice(0, 500)}` };
    }

    // Pending / InProgress / Delayed, before this build has written its first status.
    await new Promise((r) => setTimeout(r, 8000));
    return { done: false, progressMessage: "Build starting..." };
  } catch (err: any) {
    const msg = String(err?.name || err?.message || err);
    if (msg.includes("InvocationDoesNotExist")) {
      // A freshly-sent command can briefly 404 before it propagates to the instance.
      await new Promise((r) => setTimeout(r, 8000));
      return { done: false, progressMessage: "Build starting..." };
    }
    await new Promise((r) => setTimeout(r, 8000));
    return { done: false, progressMessage: `Build status check warning: ${msg.slice(0, 200)}` };
  }
}

/**
 * One-shot, tool-free question to the on-box agy (Gemini) - used for short
 * conversational steps that must not touch a build slot or the MCP scene, such
 * as the pre-build clarifying questions (see clarify.ts). Runs in its own agy
 * HOME so it never collides with a running build's conversation state, blocks
 * (polling SSM every 2s) up to timeoutMs, and returns agy's plain-text answer.
 * Throws on any failure - callers decide how to degrade.
 */
export async function runAgyOneShot(prompt: string, timeoutMs = 90000): Promise<string> {
  if (!prompt || !prompt.trim()) throw new Error("runAgyOneShot: empty prompt");
  const id = safeJobId(`one-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const inner = `#!/bin/bash
export HOME=/root
export PATH="$HOME/.local/bin:$PATH"
source /root/dbus_env.sh
mkdir -p /root/agy_oneshot/home /root/agy_oneshot/work
# Own agy HOME (no shared conversation state with builds) but the same login/state dir
mkdir -p /root/agy_oneshot/home/.gemini
[ -e /root/agy_oneshot/home/.gemini/antigravity-cli ] || ln -s /root/.gemini/antigravity-cli /root/agy_oneshot/home/.gemini/antigravity-cli
# Without this file beside it, agy treats the shared login as signed out.
ln -sfn /root/.gemini/antigravity-unified-session /root/agy_oneshot/home/.gemini/antigravity-unified-session
# Its own config with no MCP server: a chat question must never touch a slot's scene.
[ -L /root/agy_oneshot/home/.gemini/config ] && rm -f /root/agy_oneshot/home/.gemini/config
[ -d /root/agy_oneshot/home/.gemini/config ] || cp -r /root/.gemini/config /root/agy_oneshot/home/.gemini/config
echo '{"mcpServers":{}}' > /root/agy_oneshot/home/.gemini/config/mcp_config.json
echo "${gzipSync(prompt).toString("base64")}" | base64 -d | gunzip > /root/agy_oneshot/${id}.txt
cd /root/agy_oneshot/work
HOME=/root/agy_oneshot/home timeout ${Math.max(20, Math.floor(timeoutMs / 1000) - 10)} agy --model ${CLARIFY_MODEL} -p "$(cat /root/agy_oneshot/${id}.txt)" --dangerously-skip-permissions --output-format json --print-timeout ${Math.max(15, Math.floor(timeoutMs / 1000) - 15)}s 2>/dev/null < /dev/null
rm -f /root/agy_oneshot/${id}.txt
`;
  const res = await ssmClient.send(new SendCommandCommand({
    InstanceIds: [INSTANCE_ID],
    DocumentName: "AWS-RunShellScript",
    Parameters: { commands: [`echo ${b64(inner)} | base64 -d > /tmp/agy_one_${id}.sh && bash /tmp/agy_one_${id}.sh`] },
    TimeoutSeconds: Math.max(60, Math.ceil(timeoutMs / 1000) + 30),
  }));
  const commandId = res.Command?.CommandId;
  if (!commandId) throw new Error("runAgyOneShot: SendCommand returned no CommandId");

  const deadline = Date.now() + timeoutMs;
  await new Promise((r) => setTimeout(r, 2000));
  while (Date.now() < deadline) {
    try {
      const inv = await ssmClient.send(new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: INSTANCE_ID }));
      const status = inv.Status;
      if (status === "Success") {
        const out = inv.StandardOutputContent || "";
        if (!out.trim()) throw new Error("runAgyOneShot: agy returned no output (likely hit its time limit)");
        try {
          const data = JSON.parse(out.slice(out.indexOf("{")));
          return String(data.response ?? data.error ?? out);
        } catch {
          return out;
        }
      }
      if (status && !["Pending", "InProgress", "Delayed"].includes(status)) {
        throw new Error(`runAgyOneShot: command ${status}: ${(inv.StandardErrorContent || "").slice(0, 200)}`);
      }
    } catch (e: any) {
      // The invocation record can briefly not exist right after SendCommand.
      if (!/InvocationDoesNotExist/.test(String(e?.name || e?.message || e))) throw e;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("runAgyOneShot: timed out");
}
