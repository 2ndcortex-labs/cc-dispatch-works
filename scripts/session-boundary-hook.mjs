#!/usr/bin/env node
/**
 * Per-session PreToolUse boundary hook for Antigravity (.agents/hooks.json)
 * and Claude Code (.claude/settings.json).
 *
 * Enforces an irreversible per-chat-session role latch inside the shared
 * CC Dispatch Works (cc-dispatch-works) workspace:
 *   - Works Admin sessions cannot read Superintendent skills/bootloaders or
 *     run crew-driving commands (send-and-wait, wait-for-claude, tmux MCP, CC_SESSION_ROLE=super).
 *   - Superintendent sessions cannot run Works backend admin mutations
 *     (deploy-dispatch, works-setup-gsm, provision-cf-tunnel, project-factory).
 *   - Repo-maintenance sessions (neither latched admin nor super) are unaffected.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SUPER_README_URL = 'https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md';
const ROLE_DIR = process.env.CC_SESSION_ROLE_DIR || path.join(os.tmpdir(), 'cc-session-roles');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function safeSessionKey(id) {
  return String(id || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
}

function roleFileFor(sessionId) {
  return path.join(ROLE_DIR, `${safeSessionKey(sessionId)}.role`);
}

function getRole(sessionId) {
  if (!sessionId) return '';
  try {
    return fs.readFileSync(roleFileFor(sessionId), 'utf8').trim();
  } catch {
    return '';
  }
}

function setRole(sessionId, role) {
  if (!sessionId || !role) return;
  try {
    fs.mkdirSync(ROLE_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(roleFileFor(sessionId), `${role}\n`, { mode: 0o600 });
  } catch {
    // Best-effort persistence; never crash the IDE harness.
  }
}

function isAdminPrompt(text) {
  return /\bset up this workspace as works admin\b/i.test(text || '');
}

function isSuperPrompt(text) {
  return (
    /\bstart a superintendent session\b/i.test(text || '') ||
    /\bset up this workspace as a superintendent\b/i.test(text || '')
  );
}

function isSuperPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  return (
    /(?:^|\/)templates\/super-runtime\/AGENTS\.md$/i.test(norm) ||
    /(?:^|\/)(?:\.agents|\.claude)\/skills\/cc-super-[a-z0-9-]+(?:\/|$)/i.test(norm)
  );
}

function isAdminSkillName(name) {
  return /^cc-dispatch(?:-(?:org-setup|gcp-setup|bootstrap))?$/i.test(String(name || '').trim());
}

function isSuperSkillName(name) {
  return /^cc-super-[a-z0-9-]+$/i.test(String(name || '').trim());
}

function isSuperCommand(cmd) {
  const s = String(cmd || '');
  return (
    /\bCC_SESSION_ROLE\s*=\s*['"]?super\b/i.test(s) ||
    /\bsession-role\.sh\s+lock-super\b/.test(s) ||
    /(?:^|[\s"'/])send-and-wait\.sh(?:\s|$|["'])/.test(s) ||
    /(?:^|[\s"'/])wait-for-claude\.sh(?:\s|$|["'])/.test(s) ||
    /(?:^|[\s"'/])mcp-call\.sh\b[^\n]*\btmux\b/.test(s) ||
    /(?:^|[\s"'/])super-docs\.sh\b[^\n]*\b(?:hydrate|project-hydrate|save|project-save|pull-staged|import-bundle)\b/.test(s)
  );
}

function isAdminMutationCommand(cmd) {
  const s = String(cmd || '');
  return (
    /\bCC_SESSION_ROLE\s*=\s*['"]?admin\b/i.test(s) ||
    /\bsession-role\.sh\s+lock-admin\b/.test(s) ||
    /(?:^|[\s"'/])deploy-dispatch\.sh(?:\s|$|["'])/.test(s) ||
    /(?:^|[\s"'/])(?:works|org)-setup-gsm\.sh(?:\s|$|["'])/.test(s) ||
    /(?:^|[\s"'/])provision-cf-tunnel\.sh(?:\s|$|["'])/.test(s) ||
    /(?:^|[\s"'/])project-factory\.sh(?:\s|$|["'])/.test(s) ||
    (/\bgit\b/.test(s) && /\b(?:commit|push)\b/.test(s) && !/super-docs/.test(s))
  );
}

function isWriteTool(name) {
  return (
    name === 'write_file' ||
    name === 'edit_file' ||
    name === 'Write' ||
    name === 'Edit' ||
    name === 'MultiEdit' ||
    name === 'replace_file_content' ||
    name === 'multi_replace_file_content'
  );
}

function isAllowedSuperWritePath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  if (!norm) return true;
  return (
    /\/\.local\/share\/cc-super\/super-docs\//.test(norm) ||
    /^\/tmp\//.test(norm) ||
    /\/\.gemini\/antigravity\/brain\//.test(norm)
  );
}

function respond(isClaude, denyReason) {
  if (isClaude) {
    if (denyReason) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: denyReason,
          },
        }) + '\n'
      );
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }

  if (denyReason) {
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: denyReason }) + '\n');
  } else {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
  }
}

const raw = readStdin().trim();
if (!raw) {
  process.stdout.write('{}\n');
  process.exit(0);
}

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  process.stdout.write('{}\n');
  process.exit(0);
}

const isClaude = Boolean(payload.hook_event_name || payload.session_id || payload.tool_name);
const sessionId = isClaude ? payload.session_id : payload.conversationId;
const toolName = isClaude ? String(payload.tool_name || '') : String(payload.toolCall?.name || '');
const args = isClaude ? (payload.tool_input || {}) : (payload.toolCall?.args || {});
const lastUserInput = String(payload.lastUserInput || payload.prompt || '');

const commandLine = String(args.CommandLine || args.command || '');
const targetPath = String(args.Path || args.file_path || args.AbsolutePath || '');
const skillName = String(args.skill || args.name || '');

let role = getRole(sessionId);

// Latch role on explicit session startup signals (never flip an already-latched role).
if (!role) {
  if (
    isAdminPrompt(lastUserInput) ||
    /\bsession-role\.sh\s+lock-admin\b/.test(commandLine) ||
    (toolName === 'Skill' && isAdminSkillName(skillName))
  ) {
    role = 'admin';
    setRole(sessionId, 'admin');
  } else if (
    isSuperPrompt(lastUserInput) ||
    /\bsession-role\.sh\s+lock-super\b/.test(commandLine) ||
    (toolName === 'Skill' && isSuperSkillName(skillName))
  ) {
    role = 'super';
    setRole(sessionId, 'super');
  }
}

if (role === 'admin') {
  const adminDeny =
    `Blocked: this session is locked to Works Admin. Superintendent shifts and Project/Crew driving cannot run here — open a separate chat session in CC Dispatch Works and follow ${SUPER_README_URL}.`;

  if (
    (toolName === 'run_command' || toolName === 'Bash') &&
    isSuperCommand(commandLine)
  ) {
    respond(isClaude, adminDeny);
    process.exit(0);
  }
  if (
    (toolName === 'read_file' || toolName === 'view_file' || toolName === 'Read') &&
    isSuperPath(targetPath)
  ) {
    respond(isClaude, adminDeny);
    process.exit(0);
  }
  if (toolName === 'Skill' && isSuperSkillName(skillName)) {
    respond(isClaude, adminDeny);
    process.exit(0);
  }
}

if (role === 'super') {
  const superDeny =
    'Blocked: this session is locked to Superintendent. Works backend administration (deploying Dispatch, rotating vaults, provisioning Crews) belongs in your Works Admin session.';

  if (
    (toolName === 'run_command' || toolName === 'Bash') &&
    isAdminMutationCommand(commandLine)
  ) {
    respond(isClaude, superDeny);
    process.exit(0);
  }
  if (toolName === 'Skill' && isAdminSkillName(skillName)) {
    respond(isClaude, superDeny);
    process.exit(0);
  }
  if (isWriteTool(toolName) && !isAllowedSuperWritePath(targetPath)) {
    respond(
      isClaude,
      'Blocked: this session is locked to Superintendent and cannot edit cc-dispatch-works repository files. Run Supers from your dedicated cc-super workspace (only super-docs writes under ~/.local/share/cc-super/super-docs/ are allowed).'
    );
    process.exit(0);
  }
}

respond(isClaude, null);
