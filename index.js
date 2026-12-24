import express from 'express';
import cors from 'cors';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import fetch from 'node-fetch';

const app = express();
const PORT = process.env.PORT || 3000;
const WORKFLOWY_API_KEY = process.env.WORKFLOWY_API_KEY;

app.use(cors({ origin: '*' }));
app.use(express.json());

const TODAYS_DECK_ID = "c6936262-10a1-abf1-4d1a-6ac135557435";

// Helper function to fetch WorkFlowy full export and locate "Today's Deck" node (for MCP)
const fetchTodaysDeckNode = async () => {
  const response = await fetch('https://workflowy.com/api/v1/nodes-export', {
    headers: {
      Authorization: `Bearer ${WORKFLOWY_API_KEY}`,
      'Content-Type': 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`Workflowy API Error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const nodesList = Array.isArray(data) ? data : (data.nodes || data.items || []);

  // Build parent -> children map if flat nodes-export list, or search nested tree
  let foundNode = nodesList.find(
    (n) => n.id === TODAYS_DECK_ID || (n.id && n.id.includes(TODAYS_DECK_ID))
  );

  if (foundNode && !foundNode.children && !foundNode.ch) {
    // nodes-export returns a flat array with parent_id; attach direct children recursively
    const byParent = new Map();
    for (const n of nodesList) {
      const pid = n.parent_id || '__root__';
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(n);
    }
    const attachChildren = (node) => {
      const kids = (byParent.get(node.id) || []).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
      return { ...node, children: kids.map(attachChildren) };
    };
    foundNode = attachChildren(foundNode);
  }

  return { foundNode, targetId: TODAYS_DECK_ID };
};

// Helper function to fetch and format "Today's Deck" as outline text for MCP
const getTodaysDeck = async () => {
  const { foundNode, targetId } = await fetchTodaysDeckNode();

  if (!foundNode) {
    return `Could not find node with ID ${targetId}.`;
  }

  // Format the JSON node into a clean text outline for the AI
  const formatOutline = (node, depth = 0) => {
    let text = "  ".repeat(depth) + "- " + (node.name || node.nm || "Untitled");
    
    if (node.note || node.no) {
      text += `\n` + "  ".repeat(depth + 2) + `Note: ${node.note || node.no}`;
    }
    
    const children = node.children || node.ch || [];
    if (children.length > 0) {
      for (const child of children) {
        text += "\n" + formatOutline(child, depth + 1);
      }
    }
    return text;
  };

  return formatOutline(foundNode);
};

// Strip HTML tags (e.g., <a href="...">Webex</a> -> Webex) and decode common entities
const stripHtml = (str = "") =>
  str
    .replace(/<a\b[^>]*>(.*?)<\/a>/gi, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();

// Helper function to fetch direct children of "Today's Deck" via /api/v1/nodes
const getTodaysDeckCards = async (limit = 5) => {
  const url = `https://workflowy.com/api/v1/nodes?parent_id=${encodeURIComponent(TODAYS_DECK_ID)}`;
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${WORKFLOWY_API_KEY}`,
      'Content-Type': 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`Workflowy API Error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const children = (data.nodes || data.items || [])
    .slice()
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));

  const uncompleted = children.filter(
    (node) => !(node.cp || node.completed || node.completedAt)
  );

  const topItems = uncompleted.slice(0, Math.max(1, Math.min(limit, 10)));
  const total = topItems.length;

  if (total === 0) {
    return [
      {
        mode: "WORKFLOWY",
        header: "Today's Deck (Done!)",
        body: "All items in Today's Deck are completed.",
        footer: "Hold KEY: Refresh  |  BOOT: Switch mode",
      },
    ];
  }

  return topItems.map((item, idx) => {
    const title = stripHtml(item.name || item.nm || "Untitled");
    const note = stripHtml(item.note || item.no || "");
    const body = note ? `${title}\n${note}` : title;
    const isLast = idx === total - 1;

    return {
      mode: "WORKFLOWY",
      header: `Today's Deck (${idx + 1}/${total})`,
      body,
      footer: isLast
        ? "KEY: Back to #1  |  Hold KEY: Sync"
        : "KEY: Next item  |  BOOT: Switch mode",
    };
  });
};

// Factory function to create and configure the MCP server
const createMcpServer = () => {
  const server = new Server(
    {
      name: 'workflowy-mcp',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'get_workflowy_tree',
        description: 'Fetches the current Workflowy outline tree and active lists.',
        inputSchema: {
          type: 'object',
          properties: {
            filter: {
              type: 'string',
              description: 'Optional keyword to search in outline items.',
            },
          },
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === 'get_workflowy_tree') {
      try {
        const cleanText = await getTodaysDeck();
        return {
          content: [{ type: 'text', text: cleanText }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to fetch tree: ${err.message}` }],
        };
      }
    }
    throw new Error(`Tool not found: ${request.params.name}`);
  });

  return server;
};

// Global MCP instance for stateless HTTP POST JSON-RPC calls
const statelessServer = createMcpServer();
const sseTransports = new Map();

// --- 1. Streamable HTTP POST Handler (Used by modern MCP cloud validators) ---
const handleDirectJsonRpc = async (req, res) => {
  const { jsonrpc, id, method, params } = req.body || {};

  if (!jsonrpc || !method) {
    return res.status(400).json({
      jsonrpc: '2.0',
      id: id || null,
      error: { code: -32600, message: 'Invalid Request' },
    });
  }

  if (method === 'initialize') {
    return res.json({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'workflowy-mcp', version: '1.0.0' },
      },
    });
  }

  if (method === 'notifications/initialized' || method === 'initialized') {
    return res.status(200).send();
  }

  if (method === 'tools/list') {
    return res.json({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'get_workflowy_tree',
            description: 'Fetches the current Workflowy outline tree and active lists.',
            inputSchema: {
              type: 'object',
              properties: {
                filter: { type: 'string', description: 'Optional search keyword.' },
              },
            },
          },
        ],
      },
    });
  }

  if (method === 'tools/call') {
    try {
      const cleanText = await getTodaysDeck();
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: cleanText }],
        },
      });
    } catch (err) {
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Failed: ${err.message}` }],
        },
      });
    }
  }

  return res.json({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found' },
  });
};

// --- 2. SSE Handlers ---
const handleSSE = async (req, res) => {
  const host = req.get('x-forwarded-host') || req.get('host');
  const protocol = req.get('x-forwarded-proto') || req.protocol;
  const messageEndpoint = `${protocol}://${host}/message`;

  const transport = new SSEServerTransport(messageEndpoint, res);
  const server = createMcpServer();

  sseTransports.set(transport.sessionId, transport);

  req.on('close', () => {
    sseTransports.delete(transport.sessionId);
  });

  await server.connect(transport);
};

// Route SSE connections
app.get('/sse', handleSSE);
app.get('/mcp', handleSSE);

// Route HTTP POST JSON-RPC validation and requests
app.post('/', handleDirectJsonRpc);
app.post('/mcp', handleDirectJsonRpc);
app.post('/sse', handleDirectJsonRpc);

// Route SSE session messages
app.post('/message', async (req, res) => {
  const sessionId = req.query.sessionId;
  const transport = sseTransports.get(sessionId);

  if (transport) {
    await transport.handlePostMessage(req, res);
  } else {
    // Fallback to direct JSON-RPC handler if sessionId is omitted
    await handleDirectJsonRpc(req, res);
  }
});

// Ambient Deck JSON endpoint (returns top uncompleted Today's Deck items)
app.get('/api/deck', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 5;
    const cards = await getTodaysDeckCards(limit);
    res.json({
      mode: 'WORKFLOWY',
      updatedAt: new Date().toISOString(),
      cards,
    });
  } catch (err) {
    console.error('Error in /api/deck:', err);
    res.status(500).json({ error: err.message });
  }
});

// Root GET health check
app.get('/', (req, res) => {
  res.status(200).send('Workflowy MCP Server is active.');
});

app.listen(PORT, () => {
  console.log(`Workflowy MCP Server listening on port ${PORT}`);
});
