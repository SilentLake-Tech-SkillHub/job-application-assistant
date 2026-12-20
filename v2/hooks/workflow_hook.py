#!/usr/bin/env python3
"""Conversation-scoped short call route; execution facts are checked inside MCP."""
import hashlib
import json
import os
from pathlib import Path
import sys
import time
import uuid
import shlex
sys.path.insert(0, str(Path(__file__).resolve().parent))
from conversation_scope import host_role, read_active_scope
from skill_route import route_text

ROOT = Path(os.environ['RECRUITING_WORKSPACE_ROOT']).resolve()
POLICY = Path(os.environ['RECRUITING_WORKFLOW_POLICY'])
LOCK = Path(os.environ['RECRUITING_WORKFLOW_LOCK'])
STATE = Path(os.environ['RECRUITING_WORKFLOW_STATE'])
SCOPE = Path(os.environ['RECRUITING_WORKFLOW_SCOPE'])
INJECT = {'UserPromptSubmit', 'SessionStart', 'SubagentStart'}
LIFECYCLE = json.loads((Path(__file__).resolve().parents[1] / 'catalog/workflow-tools.json').read_text(encoding='utf-8'))
def _load_tool_arguments():
    # The one shared definition of text-only host tools and file argument names (hooks/tool-arguments.json).
    # Missing or unreadable: no tool counts as text-only, so everything is checked as a file operation.
    try:
        spec = json.loads(Path(__file__).with_name('tool-arguments.json').read_text(encoding='utf-8'))
        return {t.lower() for t in spec['textTools']}, set(spec['fileArgumentKeys'])
    except (OSError, ValueError, KeyError, TypeError):
        return set(), set()

TEXT_TOOLS, FILE_ARGUMENT_KEYS = _load_tool_arguments()

def _has_file_argument(value):
    if isinstance(value, dict):
        return any(k in FILE_ARGUMENT_KEYS or _has_file_argument(v) for k, v in value.items())
    if isinstance(value, list):
        return any(_has_file_argument(v) for v in value)
    return False

def text_only(kind, args):
    return kind in TEXT_TOOLS and isinstance(args, dict) and not _has_file_argument(args)

def recruiting_tool(tool):
    return 'recruiting_application_v2' in tool.replace('-', '_') or 'recruiting_login_v2' in tool.replace('-', '_')


def source_read_allowed(value):
    target = Path(value)
    if not target.is_absolute():
        target = ROOT / target
    target = target.resolve()
    package = Path(__file__).resolve().parents[1]
    return (target in {ROOT / name for name in ('AGENTS.md', '产品管理/求职目标.json',
            '产品管理/求职配置.md', '产品管理/MCP固定执行指令.md')} or
            target.suffix in {'.md', '.py', '.mjs', '.json'} and package in target.parents)


def component_cli_event(event):
    """Normalize the installed fixed CLI into the same workflow Hook path."""
    kind = event.get('tool_name', '').split('__')[-1].lower()
    if kind not in {'bash', 'exec_command', 'execute', 'shell'}:
        return event
    args = event.get('tool_input') or event.get('arguments') or {}
    if not isinstance(args, dict):
        return event
    command = args.get('command', args.get('cmd', ''))
    if any(c in command for c in ('\n', '\r', ';', '|', '&', '`', '$', '>', '<')):
        return event
    try:
        parts = shlex.split(command)
        cli = Path(__file__).resolve().parents[1] / 'scripts/cli.mjs'
        updater = cli.with_name('update-runtime.mjs')
        if len(parts) in {2, 3} and Path(parts[0]).name == 'node' and Path(parts[1]).resolve() == updater and (len(parts) == 2 or parts[2] == '--preview'):
            return {**event, 'tool_name': 'mcp__recruiting_application_v2__component_runtime', 'tool_input': {'action': 'update'}, 'component_cli': True}
        if len(parts) < 4 or Path(parts[0]).name != 'node' or Path(parts[1]).resolve() != cli:
            return event
        tail = parts[2:]
        if '--workspace' in tail:
            i = tail.index('--workspace')
            if Path(tail[i+1]).resolve() != ROOT:
                return event
            del tail[i:i+2]
        if len(tail) not in {2, 3} or tail[0] not in {'login', 'application'}:
            return event
        mode, operation = tail[:2]
        operation = {'runtime': 'component_runtime', 'list': 'runtime_info'}.get(operation, operation)
        if operation not in set(LIFECYCLE['inspections']) | set(LIFECYCLE['stages']):
            return event
        payload = json.loads(Path(tail[2]).read_text()) if len(tail) == 3 else {}
        return {**event, 'tool_name': 'mcp__recruiting_'+mode+'_v2__'+operation, 'tool_input': payload, 'component_cli': True}
    except (ValueError, IndexError, OSError):
        return event


def executor_boundary(event):
    """Enabled execution sessions may operate websites only through this MCP.

    Read-only Skill/source loading remains available. Shell programs, browser
    tools and file writes cannot become an alternative application engine.
    Maintenance conversations are deliberately outside this execution scope.
    """
    tool = event.get('tool_name', '')
    if recruiting_tool(tool):
        return
    args = event.get('tool_input') or event.get('arguments') or {}
    if isinstance(args, str):
        try: args = json.loads(args)
        except ValueError: args = {}
    kind = tool.split('__')[-1].lower()
    if text_only(kind, args):
        return
    if not isinstance(args, dict):
        args = {}
    if kind == 'view_image' and isinstance(args.get('path'), str) and Path(args['path']).is_absolute():
        return  # Read a saved MCP screenshot; this does not operate the browser.
    if kind in {'read', 'read_file', 'readfile'}:
        value = next((args.get(key) for key in ('filePath', 'file_path', 'path') if args.get(key)), None)
        if value and source_read_allowed(value):
            return
    if kind in {'bash', 'exec_command', 'execute', 'shell'}:
        command = args.get('command', args.get('cmd', ''))
        try: parts = shlex.split(command)
        except ValueError: parts = []
        # Hosts without a dedicated read-file tool still need to load the Skill.
        simple = not any(character in command for character in ('\n', '\r', ';', '|', '&', '`', '$', '>', '<'))
        if (simple and len(parts) >= 2 and parts[0] in {'cat', '/bin/cat', '/usr/bin/cat'} and
                all(not p.startswith('-') and source_read_allowed(p) for p in parts[1:])):
            return
        bootstrap = Path(__file__).resolve().with_name('conversation_scope.py')
        if (len(parts) >= 3 and Path(parts[0]).name in {'python3', 'python', Path(sys.executable).name} and
                Path(parts[1]).resolve() == bootstrap and parts[2] in {'enable', 'disable'} and
                simple):
            return
    raise ValueError('EXECUTOR_MCP_ONLY: 网站采集、映射、建库、填写、读回只允许 recruiting-login-v2 / recruiting-application-v2 或组件固定 CLI；插件缺陷请 workflow_handoff，禁止浏览器工具、脚本或直接修改运行资产替代插件')


def emit(value):
    print(json.dumps(value, ensure_ascii=False, separators=(',', ':')))


def key(session, turn):
    return hashlib.sha256((session + '\0' + turn).encode()).hexdigest()


def write_atomic(file, value):
    tmp = file.with_name(file.name + '.' + uuid.uuid4().hex + '.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as stream:
        json.dump(value, stream, ensure_ascii=False)
    os.replace(tmp, file)


def handle(event):
    started = time.perf_counter()
    cwd = Path(event.get('cwd') or ROOT).resolve()
    if (cwd != ROOT and ROOT not in cwd.parents) or host_role() == 'maintainer':
        return {}
    event = component_cli_event(event)
    name = event.get('hook_event_name')
    tool = event.get('tool_name', '')
    operation = tool.split('__')[-1]
    session, turn = event.get('session_id'), event.get('turn_id')
    receipt = STATE / (key(session, turn) + '.json') if session and turn else None

    if name not in INJECT | {'PreToolUse'}:
        return {}

    stage = name == 'PreToolUse' and recruiting_tool(tool) and operation in LIFECYCLE['stages']
    # A business call is itself the entry point. No conversation registration
    # or previous diagnostic result is needed to reach the checked core.
    if not stage:
        try:
            active = session in read_active_scope(SCOPE).get('session_ids', [])
        except (OSError, ValueError):
            active = False
        if not active:
            return {}
        if name == 'PreToolUse':
            if tool.startswith('mcp__recruiting_form__'):
                raise ValueError('V2_RUNTIME_REQUIRED_USE_RECRUITING_APPLICATION_V2')
            executor_boundary(event)
            if not recruiting_tool(tool) or operation != 'runtime_info':
                return {}

    sha = hashlib.sha256(POLICY.read_bytes()).hexdigest()
    lock = json.loads(LOCK.read_text(encoding='utf-8'))
    # 注入内容由 SKILL.md 环节表生成（C38），锁文件 route_sha256 对生成结果取值。
    route = route_text()
    route_sha = hashlib.sha256(route.encode('utf-8')).hexdigest()
    if lock.get('route_sha256') and route_sha != lock['route_sha256']:
        raise ValueError('WORKFLOW_ROUTE_HASH_CHANGED')
    if sha != lock['sha256']:
        raise ValueError('WORKFLOW_INSTRUCTION_HASH_CHANGED')

    current = {'session_id': session, 'turn_id': turn, 'sha256': sha, 'route_sha256': route_sha}
    if receipt and name not in INJECT:
        try:
            loaded = json.loads(receipt.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            loaded = {}
        if all(loaded.get(k) == v for k, v in current.items()):
            return {}

    context = ('本轮求职调用入口；后续用户明确修改及上级指令优先。\n'
               '版本：' + lock['version'] + '；SHA256：' + sha + '\n'
               '速度要求不放宽；Hook与监督开销均计入用户视角总耗时。\n\n' + route)
    if receipt:
        STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
        write_atomic(receipt, {**current, 'event': name, 'at': time.time()})
        record = {**current, 'event': name, 'instruction_bytes': len(route.encode('utf-8')),
                  'elapsed_ms': round((time.perf_counter() - started) * 1000, 3), 'at': time.time()}
        fd = os.open(STATE / 'injections.jsonl', os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, 'a', encoding='utf-8') as stream:
            stream.write(json.dumps(record, ensure_ascii=False) + '\n')
    return {'hookSpecificOutput': {'hookEventName': name, 'additionalContext': context}}


if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    try:
        emit(handle(json.load(sys.stdin)))
    except Exception as error:
        # Exit 2 is the documented blocking contract, including unreadable policy/state.
        print('固定执行指令门禁拒绝：' + str(error), file=sys.stderr)
        sys.exit(2)
