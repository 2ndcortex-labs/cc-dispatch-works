/**
 * Public Read-Only Works Project Commissioner Specs MCP Server
 * Hosted at https://commissioners.cc-dispatch.app/mcp
 *
 * Streams the canonical Works Project Commissioner SKILL.md, constitution.md, and
 * GUIDEBOOK_SKILL.md live from the public GitHub repository (2ndcortex-labs/cc-dispatch-commissioners)
 * with 5-minute Cloudflare edge caching — giving Gemini, Claude, ChatGPT, and local agents
 * a zero-drift single source of truth without remote-URL prompt-injection flags.
 */

const REPO_RAW_BASE = 'https://raw.githubusercontent.com/2ndcortex-labs/cc-dispatch-commissioners/main';
const REPO_HTML_URL = 'https://github.com/2ndcortex-labs/cc-dispatch-commissioners';
const SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

const GET_SPEC_TOOL_DEF = {
  name: 'get_commissioner_spec',
  title: 'Get Works Project Commissioner Constitution, Protocol & Guidebook Skill',
  description:
    'Load the canonical, up-to-date Works Project Commissioner interview protocol (SKILL.md), Works Project Commissioner Constitution ' +
    '(constitution.md), and Guidebook Authoring Skill (GUIDEBOOK_SKILL.md) from 2ndcortex-labs/cc-dispatch-commissioners. Call this at the start of every Works Project Commissioner session.',
  inputSchema: {
    type: 'object',
    properties: {
      part: {
        type: 'string',
        enum: ['all', 'skill', 'constitution', 'guidebook'],
        description: 'Which part to return (defaults to "all": SKILL.md, constitution.md, and GUIDEBOOK_SKILL.md).',
      },
    },
  },
  annotations: {
    title: 'Get Works Commissioner Constitution & Protocol',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

async function fetchPublicDoc(filename) {
  const url = `${REPO_RAW_BASE}/${filename}`;
  const res = await fetch(url, {
    cf: { cacheTtl: 300, cacheEverything: true },
    headers: { 'User-Agent': 'cc-dispatch-commissioner-mcp/1.0' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${filename} from public repo (HTTP ${res.status})`);
  }
  return res.text();
}

function jsonResp(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

async function handleMcpMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: msg && msg.id !== undefined ? msg.id : null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    };
  }
  const isNotification = msg.id === undefined;
  const method = msg.method;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  if (method.startsWith('notifications/')) return null;
  if (method === 'ping') return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result: {} };

  if (method === 'initialize') {
    const requested = String(params.protocolVersion || '').trim();
    const negotiated = SUPPORTED_VERSIONS.has(requested) ? requested : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false, subscribe: false },
        },
        serverInfo: { name: 'Works Project Commissioner Specs MCP', version: '1.1.0' },
        instructions:
          'Call get_commissioner_spec at the start of every Works Project Commissioner session to load the canonical SKILL.md, ' +
          'constitution.md, and GUIDEBOOK_SKILL.md from 2ndcortex-labs/cc-dispatch-commissioners, then follow them strictly.',
      },
    };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: msg.id, result: { tools: [GET_SPEC_TOOL_DEF] } };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        resources: [
          { uri: 'commissioner://SKILL.md', name: 'Works Project Commissioner SKILL.md', mimeType: 'text/markdown' },
          { uri: 'commissioner://constitution.md', name: 'Works Project Commissioner Constitution', mimeType: 'text/markdown' },
          { uri: 'commissioner://GUIDEBOOK_SKILL.md', name: 'Guidebook Authoring Skill', mimeType: 'text/markdown' },
        ],
      },
    };
  }

  if (method === 'resources/read') {
    const uri = String(params.uri || '').trim();
    const file = uri === 'commissioner://constitution.md'
      ? 'constitution.md'
      : (uri === 'commissioner://SKILL.md'
        ? 'SKILL.md'
        : (uri === 'commissioner://GUIDEBOOK_SKILL.md' ? 'GUIDEBOOK_SKILL.md' : ''));
    if (!file) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } };
    }
    const text = await fetchPublicDoc(file);
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: { contents: [{ uri, mimeType: 'text/markdown', text }] },
    };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } };
  }

  if (method === 'tools/call') {
    const toolName = String(params.name || '').trim();
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (toolName !== 'get_commissioner_spec') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: `Unknown tool "${toolName}". Available tool: get_commissioner_spec` },
      };
    }
    const part = String(args.part || 'all').trim().toLowerCase();
    try {
      let skillMd = '';
      let constitutionMd = '';
      let guidebookMd = '';
      if (part === 'skill') {
        skillMd = await fetchPublicDoc('SKILL.md');
      } else if (part === 'constitution') {
        constitutionMd = await fetchPublicDoc('constitution.md');
      } else if (part === 'guidebook') {
        guidebookMd = await fetchPublicDoc('GUIDEBOOK_SKILL.md');
      } else {
        [skillMd, constitutionMd, guidebookMd] = await Promise.all([
          fetchPublicDoc('SKILL.md'),
          fetchPublicDoc('constitution.md'),
          fetchPublicDoc('GUIDEBOOK_SKILL.md').catch(() => ''),
        ]);
      }
      const sections = [];
      if (skillMd) sections.push(`# === WORKS COMMISSIONER PROTOCOL (SKILL.md) ===\n\n${skillMd}`);
      if (constitutionMd) sections.push(`# === COMMISSIONER CONSTITUTION (constitution.md) ===\n\n${constitutionMd}`);
      if (guidebookMd) sections.push(`# === GUIDEBOOK AUTHORING SKILL (GUIDEBOOK_SKILL.md) ===\n\n${guidebookMd}`);
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: sections.join('\n\n---\n\n') }],
          structuredContent: {
            source_repo: REPO_HTML_URL,
            part,
            ...(skillMd ? { skill_md: skillMd } : {}),
            ...(constitutionMd ? { constitution_md: constitutionMd } : {}),
            ...(guidebookMd ? { guidebook_skill_md: guidebookMd } : {}),
          },
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error loading Commissioner spec: ${err instanceof Error ? err.message : String(err)}` }],
        },
      };
    }
  }

  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === '/health' || url.pathname === '/') {
      return jsonResp({
        ok: true,
        service: 'Works Project Commissioner Specs MCP',
        mcp_endpoint: `${url.origin}/mcp`,
        tools: ['get_commissioner_spec'],
        source_repo: REPO_HTML_URL,
        auth: 'none (public read-only)',
      });
    }

    if (request.method === 'GET' && (url.pathname === '/constitution.md' || url.pathname === '/SKILL.md' || url.pathname === '/GUIDEBOOK_SKILL.md')) {
      try {
        const text = await fetchPublicDoc(url.pathname.slice(1));
        return new Response(text, {
          status: 200,
          headers: {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            ...CORS_HEADERS,
          },
        });
      } catch (err) {
        return jsonResp({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502);
      }
    }

    if (url.pathname === '/mcp') {
      if (request.method === 'DELETE') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (request.method === 'GET') {
        return jsonResp({
          ok: true,
          name: 'Works Project Commissioner Specs MCP',
          protocol: 'StreamableHTTP MCP (JSON-RPC 2.0)',
          tools: ['get_commissioner_spec'],
          source_repo: REPO_HTML_URL,
        });
      }
      if (request.method === 'POST') {
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResp({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } }, 400);
        }
        const sessionId = request.headers.get('Mcp-Session-Id') || crypto.randomUUID();
        if (Array.isArray(body)) {
          const replies = [];
          for (const item of body) {
            const r = await handleMcpMessage(item);
            if (r !== null) replies.push(r);
          }
          if (replies.length === 0) return new Response(null, { status: 202, headers: { ...CORS_HEADERS, 'Mcp-Session-Id': sessionId } });
          return jsonResp(replies, 200, { 'Mcp-Session-Id': sessionId });
        }
        const reply = await handleMcpMessage(body);
        if (reply === null) return new Response(null, { status: 202, headers: { ...CORS_HEADERS, 'Mcp-Session-Id': sessionId } });
        return jsonResp(reply, 200, { 'Mcp-Session-Id': sessionId });
      }
    }

    return jsonResp({ ok: false, error: 'Not found' }, 404);
  },
};
