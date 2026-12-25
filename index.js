import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import sharp from 'sharp';
import ffmpegPath from 'ffmpeg-static';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import fetch from 'node-fetch';

const execFileAsync = promisify(execFile);
sharp.cache(false);
sharp.concurrency(1);

const app = express();
const PORT = process.env.PORT || 3000;
const WORKFLOWY_API_KEY = process.env.WORKFLOWY_API_KEY;
const WORKFLOWY_API_BASE = (process.env.WORKFLOWY_API_BASE || 'https://workflowy.com/api/v1').replace(/\/+$/, '');

app.use(cors({ origin: '*' }));
app.use(express.json());

const TODAYS_DECK_ID = "c6936262-10a1-abf1-4d1a-6ac135557435";
const DOING_NOW_ID   = "5182179e-4e8e-2330-1ea0-f85cd3c93953";
const DINNERS_ID     = "49a564ca-1e08-b7fb-7741-a2b21d35e384";
const LUNCH_ID       = "92e34ada-ad49-3081-539f-bfc27194631d";
const QUESTION_ID    = "eca47c54-9d0e-4f12-a31f-b44d6afae8a7";
const FLASHCARD_ID   = "50b776c8-e015-7ae7-fa84-e9fe7149084f";
const CAPTURE_ID     = "33aeecb9-cecc-48c6-95cb-c78b79005340";
const PHOTOS_ID      = "2074838a-d14f-4c8f-86b9-bb90049e28b6";
const SPELLFLOW_WORDS_ID = process.env.SPELLFLOW_WORDS_ID || "2f070bad-a4c8-e7e7-9c1e-ecd4c56a712a";
const DIGEST_DOC_ID  = "1XtDqAHM8oeuc9wSW2pOErTP_90W3blTx5o3UZVnRhNQ";
const WC_DEVO_DOC_ID = "12TgTQfEgI2t_8rA2hjOIilTUuvammmcg2AQ8hr8EA1Q";

// Helper function to fetch direct children of a node via /api/v1/nodes
const fetchDirectChildren = async (parentId) => {
  const url = `${WORKFLOWY_API_BASE}/nodes?parent_id=${encodeURIComponent(parentId)}`;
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
  return (data.nodes || data.items || [])
    .slice()
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
};

// Recursively fetch subtree under a node via /api/v1/nodes (avoids loading full-account nodes-export)
const fetchNodeTree = async (parentId, depth = 0, maxDepth = 5) => {
  const kids = await fetchDirectChildren(parentId);
  if (depth >= maxDepth) return kids;
  return Promise.all(
    kids.map(async (k) => ({
      ...k,
      children: await fetchNodeTree(k.id, depth + 1, maxDepth),
    }))
  );
};

// Helper function to locate "Today's Deck" node and its subtree (for MCP)
const fetchTodaysDeckNode = async () => {
  const children = await fetchNodeTree(TODAYS_DECK_ID, 0, 5);
  const foundNode = { id: TODAYS_DECK_ID, name: "Today's Deck", children };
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

// Strip HTML tags, decode common entities, and remove emoji glyphs that U8g2 Latin fonts can't render
const stripHtml = (str = "") =>
  str
    .replace(/<a\b[^>]*>(.*?)<\/a>/gi, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();

const isUncompleted = (node) => !(node.cp || node.completed || node.completedAt);

// Helper function to fetch direct children of "Today's Deck" via /api/v1/nodes
const getTodaysDeckCards = async (limit = 5) => {
  const children = await fetchDirectChildren(TODAYS_DECK_ID);
  const uncompleted = children.filter(isUncompleted);

  const topItems = uncompleted.slice(0, Math.max(1, Math.min(limit, 10)));
  const total = topItems.length;

  if (total === 0) {
    return [
      {
        mode: "TODAY'S DECK",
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
      mode: "TODAY'S DECK",
      header: `Today's Deck (${idx + 1}/${total})`,
      body,
      footer: isLast
        ? "KEY: Back to #1  |  Hold KEY: Sync"
        : "KEY: Next item  |  2x KEY: Back",
    };
  });
};

// Helper: fetch Dinners -> Monday..Sunday -> Recipes and flatten into step-by-step cards
// Rotates days so today's day of the week appears first
const getDinnerRecipeCards = async (tz = "America/Chicago") => {
  const rawDayNodes = (await fetchDirectChildren(DINNERS_ID)).filter(isUncompleted);
  const todayName = new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    timeZone: tz,
  }).format(new Date()).toLowerCase();

  const todayIdx = rawDayNodes.findIndex((d) =>
    stripHtml(d.name || "").toLowerCase().startsWith(todayName)
  );
  const dayNodes = todayIdx > 0
    ? [...rawDayNodes.slice(todayIdx), ...rawDayNodes.slice(0, todayIdx)]
    : rawDayNodes;

  const cards = [];

  for (const dayNode of dayNodes) {
    const dayName = stripHtml(dayNode.name || "");
    if (!dayName) continue;

    const mealNodes = (await fetchDirectChildren(dayNode.id)).filter((m) => {
      const name = stripHtml(m.name || "");
      return name.length > 0 && isUncompleted(m);
    });

    for (const meal of mealNodes) {
      const mealName = stripHtml(meal.name || "");
      const mealNote = stripHtml(meal.note || "");
      const sections = (await fetchDirectChildren(meal.id)).filter(isUncompleted);

      const mealSteps = [];
      let ingredientsList = [];

      for (const sec of sections) {
        const secName = stripHtml(sec.name || "");
        if (!secName) continue;

        if (/^ingredients$/i.test(secName)) {
          const ingNodes = (await fetchDirectChildren(sec.id)).filter(isUncompleted);
          ingredientsList = ingNodes
            .map((n) => stripHtml(n.name || ""))
            .filter(Boolean);
        } else if (/^directions$/i.test(secName)) {
          const dirChildren = (await fetchDirectChildren(sec.id)).filter(isUncompleted);
          for (const dc of dirChildren) {
            const dcName = stripHtml(dc.name || "");
            if (!dcName) continue;
            const subNodes = (await fetchDirectChildren(dc.id)).filter(isUncompleted);
            // If dc is a phase like "Prep" or "Cook" with sub-steps, promote each sub-step
            if (subNodes.length > 0 && /^(prep|cook|finish|assemble|bake|serve)/i.test(dcName)) {
              for (const step of subNodes) {
                const stepText = stripHtml(step.name || "");
                if (!stepText) continue;
                const stepNote = stripHtml(step.note || "");
                const nested = (await fetchDirectChildren(step.id)).filter(isUncompleted);
                let fullBody = `[${dcName}] ${stepText}`;
                if (nested.length > 0) {
                  const nestedNames = nested.map((x) => stripHtml(x.name || "")).filter(Boolean);
                  if (nestedNames.length > 0) {
                    fullBody += `\n• ${nestedNames.join(", ")}`;
                  }
                }
                if (stepNote) fullBody += `\n(${stepNote})`;
                mealSteps.push(fullBody);
              }
            } else {
              const dcNote = stripHtml(dc.note || "");
              let fullBody = dcName;
              if (subNodes.length > 0) {
                const subNames = subNodes.map((x) => stripHtml(x.name || "")).filter(Boolean);
                if (subNames.length > 0) fullBody += `\n• ${subNames.join(", ")}`;
              }
              if (dcNote) fullBody += `\n(${dcNote})`;
              mealSteps.push(fullBody);
            }
          }
        }
      }

      // Build cards for this meal
      const shortTitle = mealName.length > 26 ? mealName.slice(0, 23) + "..." : mealName;
      if (ingredientsList.length === 0 && mealSteps.length === 0) {
        cards.push({
          mode: "RECIPE",
          header: `${dayName}: Dinner`,
          body: mealNote ? `${mealName}\n${mealNote}` : mealName,
          footer: "KEY: Next dinner  |  BOOT: Switch mode",
        });
      } else {
        const mealCards = [];
        if (ingredientsList.length > 0) {
          mealCards.push({
            headerPrefix: `${dayName}: ${shortTitle}`,
            body: `Ingredients: ${ingredientsList.join(", ")}`,
          });
        }
        for (const stepBody of mealSteps) {
          mealCards.push({
            headerPrefix: shortTitle,
            body: stepBody,
          });
        }
        const total = mealCards.length;
        mealCards.forEach((mc, idx) => {
          cards.push({
            mode: "RECIPE",
            header: `${mc.headerPrefix} (${idx + 1}/${total})`,
            body: mc.body,
            footer: idx === total - 1
              ? "KEY: Next dinner  |  BOOT: Switch mode"
              : `Press KEY for Step ${idx + 2}`,
          });
        });
      }
    }
  }

  if (cards.length === 0) {
    return [
      {
        mode: "RECIPE",
        header: "Dinners (Empty)",
        body: "No dinner recipes found under Dinners this week.",
        footer: "Hold KEY: Sync  |  BOOT: Switch mode",
      },
    ];
  }

  return cards;
};

// Helper: fetch Weekly Lunch -> supports grouped (Kyle, Ariel, Salad) or flat ingredient lists
const getLunchCards = async () => {
  const topNodes = (await fetchDirectChildren(LUNCH_ID)).filter(
    (n) => isUncompleted(n) && stripHtml(n.name || "").length > 0
  );

  if (topNodes.length === 0) {
    return [
      {
        mode: "LUNCH",
        header: "Weekly Lunch (Empty)",
        body: "No lunch items found in WorkFlowy.",
        footer: "Hold KEY: Sync  |  BOOT: Switch mode",
      },
    ];
  }

  // Check each top node for children
  const groups = await Promise.all(
    topNodes.map(async (node) => {
      const name = stripHtml(node.name || "");
      const note = stripHtml(node.note || "");
      const children = (await fetchDirectChildren(node.id)).filter(
        (c) => isUncompleted(c) && stripHtml(c.name || "").length > 0
      );
      return { name, note, children };
    })
  );

  const hasSubgroups = groups.some((g) => g.children.length > 0);
  if (!hasSubgroups) {
    // Flat ingredient list
    const items = groups.map((g) => (g.note ? `${g.name} (${g.note})` : g.name));
    const body = items.length <= 6 ? items.map((x) => `• ${x}`).join("\n") : items.join(", ");
    return [
      {
        mode: "LUNCH",
        header: "Weekly Lunch",
        body,
        footer: "Hold KEY: Sync  |  BOOT: Switch mode",
      },
    ];
  }

  const total = groups.length;
  return groups.map((g, idx) => {
    let body = "";
    if (g.children.length > 0) {
      const items = g.children.map((c) => {
        const cn = stripHtml(c.name || "");
        const cnote = stripHtml(c.note || "");
        return cnote ? `${cn} (${cnote})` : cn;
      });
      body = items.length <= 6 ? items.map((x) => `• ${x}`).join("\n") : items.join(", ");
    } else {
      body = g.note ? `${g.name}\n(${g.note})` : g.name;
    }

    return {
      mode: "LUNCH",
      header: `Lunch: ${g.name} (${idx + 1}/${total})`,
      body,
      footer: idx === total - 1
        ? "KEY: Back to #1  |  Hold KEY: Sync"
        : "KEY: Next lunch  |  BOOT: Switch mode",
    };
  });
};

// Helper: fetch Question of the Day (top-level bullets only, no sub-bullets, randomized)
const getQuestionCards = async () => {
  const questions = (await fetchDirectChildren(QUESTION_ID))
    .filter(isUncompleted)
    .map((n) => stripHtml(n.name || ""))
    .filter(Boolean);

  if (questions.length === 0) {
    return [
      {
        mode: "QUESTION",
        header: "Question of the Day",
        body: "No questions found in WorkFlowy.",
        footer: "Hold KEY: Sync  |  BOOT: Switch mode",
      },
    ];
  }

  // Fisher-Yates shuffle on every sync
  for (let i = questions.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [questions[i], questions[j]] = [questions[j], questions[i]];
  }

  const selected = questions.slice(0, 20);
  const total = selected.length;

  return selected.map((q, idx) => ({
    mode: "QUESTION",
    header: `Question (${idx + 1}/${total})`,
    body: q,
    footer: idx === total - 1
      ? "KEY: Restart  |  Hold KEY: Shuffle"
      : "KEY: Next question  |  Hold KEY: Shuffle",
  }));
};

// Helper: fetch Kyle's Leitner Box (Levels -> Prompt bullet + Answer note)
const getFlashcardCards = async () => {
  const levelNodes = (await fetchDirectChildren(FLASHCARD_ID)).filter(
    (n) => isUncompleted(n) && stripHtml(n.name || "").length > 0
  );

  const pairs = [];
  for (const levelNode of levelNodes) {
    const levelName = stripHtml(levelNode.name || "");
    const items = (await fetchDirectChildren(levelNode.id)).filter(
      (c) => isUncompleted(c) && stripHtml(c.name || "").length > 0
    );

    // Shuffle within each level so lower levels appear first in fresh order
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }

    for (const item of items) {
      const prompt = stripHtml(item.name || "");
      const answer = stripHtml(item.note || "");
      pairs.push({
        levelName,
        prompt,
        answer: answer || "(No answer note yet)",
      });
    }
  }

  if (pairs.length === 0) {
    return [
      {
        mode: "FLASHCARD",
        header: "Leitner Box (Empty)",
        body: "No flashcards found in WorkFlowy.",
        footer: "Hold KEY: Sync  |  BOOT: Switch mode",
      },
    ];
  }

  // Cap at 18 flashcards (36 cards total, within ESP32's 40-card per-mode buffer)
  const selected = pairs.slice(0, 18);
  const total = selected.length;
  const cards = [];

  selected.forEach((fc, idx) => {
    cards.push({
      mode: "FLASHCARD",
      header: `${fc.levelName} (${idx + 1}/${total}) - PROMPT`,
      body: fc.prompt,
      footer: "KEY: Flip answer  |  2x KEY: Back",
    });
    cards.push({
      mode: "FLASHCARD",
      header: `${fc.levelName} (${idx + 1}/${total}) - ANSWER`,
      body: fc.answer,
      footer: idx === total - 1
        ? "KEY: Restart  |  Hold KEY: Shuffle"
        : "KEY: Next card  |  2x KEY: Back",
    });
  });

  return cards;
};

// Helper: fetch "Things I Could Be Doing Right Now" (categories -> items, skipping "More ..." bullets)
const getDoingNowCards = async () => {
  const categories = (await fetchDirectChildren(DOING_NOW_ID)).filter(
    (c) => isUncompleted(c) && stripHtml(c.name || "").length > 0
  );

  const rawCards = [];
  for (const cat of categories) {
    const catName = stripHtml(cat.name || "");
    const items = (await fetchDirectChildren(cat.id)).filter((item) => {
      if (!isUncompleted(item)) return false;
      const name = stripHtml(item.name || "");
      if (!name) return false;
      if (/^more\b/i.test(name)) return false; // Skip "More Chores", "More Social Plans/Ideas", etc.
      return true;
    });

    const catShort = catName.length > 26 ? catName.slice(0, 23) + "..." : catName;
    items.forEach((item) => {
      const title = stripHtml(item.name || "");
      const note = stripHtml(item.note || "");
      rawCards.push({
        catShort,
        body: note ? `${title}\n${note}` : title,
      });
    });
  }

  if (rawCards.length === 0) {
    return [
      {
        mode: "DOING NOW",
        header: "Things To Do (Empty)",
        body: "No active items found in Things I Could Be Doing Right Now.",
        footer: "Hold KEY: Sync  |  BOOT: Switch mode",
      },
    ];
  }

  const selected = rawCards.slice(0, 40);
  const total = selected.length;
  return selected.map((c, idx) => ({
    mode: "DOING NOW",
    header: `${c.catShort} (${idx + 1}/${total})`,
    body: c.body,
    footer: idx === total - 1
      ? "KEY: Back to #1  |  2x KEY: Back"
      : "KEY: Next  |  2x KEY: Back",
  }));
};

// Daily cache so Gemini only runs once per calendar day (unless ?refresh=1)
let dailyCache = { dateKey: '', focusQuestion: '', wcFact: '' };

const fetchGoogleDocText = async (docId) => {
  const url = `https://docs.google.com/document/d/${docId}/export?format=txt`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Google Doc fetch failed (${res.status}) for ${docId}`);
  }
  return await res.text();
};

const callGeminiText = async (prompt) => {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': geminiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini error (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return (data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join(' ') || '').trim();
};

// Helper: Daily Calendar + Action-Oriented Focus Question + TN Workers' Comp Daily Fact
const getDailyCards = async (tz = 'America/Chicago', forceRefresh = false) => {
  const now = new Date();
  const dateKey = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now); // YYYY-MM-DD
  const dateHeader = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: tz,
  }).format(now);
  const shortDate = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: tz,
  }).format(now);

  if (forceRefresh || dailyCache.dateKey !== dateKey || !dailyCache.focusQuestion || !dailyCache.wcFact) {
    const [digestText, wcText] = await Promise.all([
      fetchGoogleDocText(DIGEST_DOC_ID).catch(() => ''),
      fetchGoogleDocText(WC_DEVO_DOC_ID).catch(() => ''),
    ]);

    const dayOfYear = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000);

    const focusPrompt = `Today is ${dateHeader}. Based on Kyle's Workflowy Daily Digest below, write ONE sharp, thought-provoking, action-oriented question (under 210 characters) that cuts through noise and drives his highest-leverage focus today. Return ONLY the question—no quotes, no preamble, no markdown.\n\nDIGEST:\n${digestText.slice(0, 7000)}`;

    const wcPrompt = `Today is ${dateHeader} (day #${dayOfYear}). From Kyle's Tennessee Workers' Compensation curriculum/devotional doc below, select or distill ONE specific, accurate daily fact (citing the T.C.A. section or Tenn. Comp. R. & Regs. 0800-02 rule and a crisp plain-English takeaway, under 230 characters total). If multiple Day entries exist, pick one matching today or rotate by day #${dayOfYear}. Return ONLY the fact—no quotes, no markdown.\n\nWC DOC:\n${wcText.slice(0, 9000)}`;

    const [focusQuestion, wcFact] = await Promise.all([
      digestText
        ? callGeminiText(focusPrompt).catch(() => "What is the single highest-leverage action you can finish before noon today?")
        : Promise.resolve("Could not read Workflowy Daily Digest doc."),
      wcText
        ? callGeminiText(wcPrompt).catch(() => "T.C.A. § 50-6-116: Workers' comp laws are construed fairly and impartially—favoring neither employee nor employer.")
        : Promise.resolve("Could not read WC Devo Index doc."),
    ]);

    dailyCache = {
      dateKey,
      focusQuestion: stripHtml(focusQuestion),
      wcFact: stripHtml(wcFact),
    };
  }

  return [
    {
      mode: "DAILY",
      header: dateHeader,
      body: dailyCache.focusQuestion,
      footer: "KEY: TN WC Daily Fact  |  BOOT: Switch mode",
    },
    {
      mode: "DAILY",
      header: `TN WC Fact (${shortDate})`,
      body: dailyCache.wcFact,
      footer: "KEY: Focus Question  |  Hold KEY: Sync",
    },
  ];
};

// --- SpellFlow Aloud Helpers (Misspelled Words node) ---
const stripHtmlPreserveText = (str = "") =>
  String(str)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const parseSpellflowBullet = (rawName = "", rawNote = "") => {
  const rawStr = String(rawName);
  const lowerOriginal = rawStr.toLowerCase();
  const cleanedName = stripHtmlPreserveText(rawStr);
  if (!cleanedName) return null;

  const lowerRaw = cleanedName.toLowerCase();
  if (
    lowerRaw === "misspelled words" ||
    lowerOriginal.includes("spellingtraining") ||
    lowerOriginal.includes("quizlet") ||
    lowerOriginal.includes("workflowy.com") ||
    lowerRaw.includes("partial list")
  ) {
    return null;
  }

  // Extract inline parenthetical hints before stripping them from the word candidate
  const inlineHints = [];
  const withoutParens = cleanedName.replace(/\(([^)]*)\)/g, (_, inner) => {
    const hint = stripHtmlPreserveText(inner).replace(/https?:\/\/[^\s)]+/gi, "").trim();
    if (hint) inlineHints.push(hint);
    return " ";
  });

  const candidate = withoutParens
    .replace(/https?:\/\/[^\s)]+/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, "")
    .trim();

  if (
    candidate.length < 2 ||
    candidate.length > 40 ||
    !/[a-zA-Z]{2,}/.test(candidate) ||
    candidate.split(/\s+/).length > 3
  ) {
    return null;
  }

  const cleanedNote = stripHtmlPreserveText(rawNote)
    .replace(/https?:\/\/[^\s)]+/gi, "")
    .trim();

  const noteParts = [...new Set([...inlineHints, cleanedNote].filter(Boolean))];
  return {
    word: candidate.toLowerCase(),
    displayWord: candidate,
    note: noteParts.join(" · "),
  };
};

// Track all node IDs (completed + uncompleted) under SPELLFLOW_WORDS_ID to scope mutations
const spellflowAllowedNodeIds = new Set();

const isValidNodeId = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{8,64}$/.test(id.trim());

const fetchSpellflowSubtree = async (parentId = SPELLFLOW_WORDS_ID, depth = 0, maxDepth = 3, visited = new Set()) => {
  if (visited.has(parentId)) return [];
  visited.add(parentId);

  const kids = await fetchDirectChildren(parentId);
  const results = [];

  for (const node of kids) {
    if (node.id && visited.has(node.id)) {
      continue;
    }
    if (node.id) {
      spellflowAllowedNodeIds.add(node.id);
    }
    let children = [];
    if (depth < maxDepth && node.id) {
      children = await fetchSpellflowSubtree(node.id, depth + 1, maxDepth, visited);
    }
    results.push({ node, children });
  }

  return results;
};

const refreshSpellflowSubtree = async () => {
  spellflowAllowedNodeIds.clear();
  return fetchSpellflowSubtree(SPELLFLOW_WORDS_ID, 0, 3, new Set());
};

const ensureSpellflowNodeIdsAllowed = async (ids) => {
  const cleanIds = [...new Set(ids.map((id) => (typeof id === "string" ? id.trim() : "")))];
  if (cleanIds.length === 0 || cleanIds.some((id) => !isValidNodeId(id))) {
    return { allowed: false, cleanIds };
  }

  const hasAll = cleanIds.every((id) => spellflowAllowedNodeIds.has(id));
  if (!hasAll) {
    await refreshSpellflowSubtree();
  }

  return {
    allowed: cleanIds.every((id) => spellflowAllowedNodeIds.has(id)),
    cleanIds,
  };
};

const getSpellflowWords = async () => {
  const tree = await refreshSpellflowSubtree();
  const byWord = new Map();

  const walk = (entries, group = null) => {
    for (const { node, children } of entries) {
      if (!isUncompleted(node)) continue;

      if (children.length > 0) {
        const nextGroup = stripHtmlPreserveText(node.name || "") || group;
        walk(children, nextGroup);
        continue;
      }

      const parsed = parseSpellflowBullet(node.name || "", node.note || "");
      if (!parsed) continue;

      const existing = byWord.get(parsed.word);
      if (existing) {
        if (node.id && !existing.nodeIds.includes(node.id)) {
          existing.nodeIds.push(node.id);
        }
        if (!existing.note && parsed.note) {
          existing.note = parsed.note;
        }
      } else {
        byWord.set(parsed.word, {
          id: node.id,
          word: parsed.word,
          displayWord: parsed.displayWord,
          note: parsed.note,
          group,
          priority: node.priority ?? 0,
          nodeIds: node.id ? [node.id] : [],
        });
      }
    }
  };

  walk(tree, null);
  const words = [...byWord.values()];

  return {
    parentId: SPELLFLOW_WORDS_ID,
    count: words.length,
    updatedAt: new Date().toISOString(),
    words,
  };
};

const setWorkflowyNodeCompleted = async (nodeId, completed = true) => {
  const action = completed ? "complete" : "uncomplete";
  const url = `${WORKFLOWY_API_BASE}/nodes/${encodeURIComponent(nodeId)}/${action}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WORKFLOWY_API_KEY}`,
      "Content-Type": "application/json",
    },
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Workflowy ${action} error (${response.status}): ${errText || response.statusText}`);
  }
  return true;
};

const createSpellflowWord = async (rawWord, rawNote = "") => {
  const parsed = parseSpellflowBullet(rawWord, rawNote);
  if (!parsed) {
    const err = new Error("Please provide a valid spelling word (2-40 characters, no links).");
    err.statusCode = 400;
    throw err;
  }

  const payload = {
    parent_id: SPELLFLOW_WORDS_ID,
    name: parsed.displayWord,
    position: "top",
  };
  if (parsed.note) {
    payload.note = parsed.note;
  }

  const response = await fetch(`${WORKFLOWY_API_BASE}/nodes`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WORKFLOWY_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Workflowy create error (${response.status}): ${errText || response.statusText}`);
  }

  const data = await response.json();
  const itemId = data.item_id || data.id;
  if (itemId) {
    spellflowAllowedNodeIds.add(itemId);
  }

  return {
    id: itemId,
    word: parsed.word,
    displayWord: parsed.displayWord,
    note: parsed.note,
    group: null,
    nodeIds: itemId ? [itemId] : [],
  };
};

// Shared MCP tool definitions and executor
const MCP_TOOLS = [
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
  {
    name: 'get_misspelled_words',
    description: 'Fetches active (uncompleted) misspelled words from the SpellFlow Workflowy node.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'complete_misspelled_word',
    description: 'Marks a misspelled word node inside the SpellFlow Workflowy list as complete (or uncomplete).',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Workflowy node ID under the Misspelled Words list.',
        },
        completed: {
          type: 'boolean',
          description: 'True to mark complete (default), false to uncomplete.',
        },
      },
      required: ['id'],
    },
  },
];

const executeMcpTool = async (name, args = {}) => {
  if (name === 'get_workflowy_tree') {
    const cleanText = await getTodaysDeck();
    return {
      content: [{ type: 'text', text: cleanText }],
    };
  }

  if (name === 'get_misspelled_words') {
    const result = await getSpellflowWords();
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }

  if (name === 'complete_misspelled_word') {
    const nodeId = args?.id;
    const completed = args?.completed !== false;
    const { allowed, cleanIds } = await ensureSpellflowNodeIdsAllowed([nodeId]);
    if (!allowed) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Node ID is not within the SpellFlow Misspelled Words list: ${nodeId}` }],
      };
    }
    await setWorkflowyNodeCompleted(cleanIds[0], completed);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: true, id: cleanIds[0], completed }),
        },
      ],
    };
  }

  throw new Error(`Tool not found: ${name}`);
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
    tools: MCP_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      return await executeMcpTool(request.params.name, request.params.arguments || {});
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed: ${err.message}` }],
      };
    }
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
        tools: MCP_TOOLS,
      },
    });
  }

  if (method === 'tools/call') {
    try {
      const toolName = params?.name || 'get_workflowy_tree';
      const result = await executeMcpTool(toolName, params?.arguments || {});
      return res.json({
        jsonrpc: '2.0',
        id,
        result,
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

  const cleanup = () => sseTransports.delete(transport.sessionId);
  req.on('close', cleanup);
  res.on('close', cleanup);
  transport.onclose = cleanup;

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

// Auth middleware for Ambient Deck endpoints
const requireDeckAuth = (req, res, next) => {
  const expected = process.env.DECK_API_TOKEN;
  if (!expected) {
    return res.status(503).json({ error: 'DECK_API_TOKEN is not configured on the server.' });
  }

  const authHeader = req.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const provided = bearerToken || req.get('x-deck-token') || '';

  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
};

// Auth middleware for SpellFlow endpoints (accepts SPELLFLOW_API_TOKEN or DECK_API_TOKEN)
const requireSpellflowAuth = (req, res, next) => {
  const validTokens = [process.env.SPELLFLOW_API_TOKEN, process.env.DECK_API_TOKEN].filter(Boolean);
  if (validTokens.length === 0) {
    return res.status(503).json({ error: 'Neither SPELLFLOW_API_TOKEN nor DECK_API_TOKEN is configured on the server.' });
  }

  const authHeader = req.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const provided = bearerToken || req.get('x-spellflow-token') || req.get('x-deck-token') || '';
  const providedBuf = Buffer.from(provided);

  const matched = validTokens.some((expected) => {
    const expectedBuf = Buffer.from(expected);
    return providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf);
  });

  if (!matched) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
};

// SpellFlow REST API endpoints (always fresh, scoped to SPELLFLOW_WORDS_ID)
app.get('/api/spellflow/words', requireSpellflowAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const data = await getSpellflowWords();
    res.json(data);
  } catch (err) {
    console.error('Error in GET /api/spellflow/words:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/spellflow/words', requireSpellflowAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const item = await createSpellflowWord(req.body?.word || '', req.body?.note || '');
    res.status(201).json({ ok: true, item });
  } catch (err) {
    console.error('Error in POST /api/spellflow/words:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/spellflow/words/:id/complete', requireSpellflowAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const extraIds = Array.isArray(req.body?.nodeIds) ? req.body.nodeIds : [];
    const { allowed, cleanIds } = await ensureSpellflowNodeIdsAllowed([req.params.id, ...extraIds]);
    if (!allowed) {
      return res.status(403).json({ error: 'One or more node IDs are not inside the SpellFlow Misspelled Words list.' });
    }
    for (const nodeId of cleanIds) {
      await setWorkflowyNodeCompleted(nodeId, true);
    }
    res.json({ ok: true, completedIds: cleanIds });
  } catch (err) {
    console.error('Error in POST /api/spellflow/words/:id/complete:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/spellflow/words/:id/uncomplete', requireSpellflowAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const extraIds = Array.isArray(req.body?.nodeIds) ? req.body.nodeIds : [];
    const { allowed, cleanIds } = await ensureSpellflowNodeIdsAllowed([req.params.id, ...extraIds]);
    if (!allowed) {
      return res.status(403).json({ error: 'One or more node IDs are not inside the SpellFlow Misspelled Words list.' });
    }
    for (const nodeId of cleanIds) {
      await setWorkflowyNodeCompleted(nodeId, false);
    }
    res.json({ ok: true, uncompletedIds: cleanIds });
  } catch (err) {
    console.error('Error in POST /api/spellflow/words/:id/uncomplete:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Ambient Deck JSON endpoint (returns top uncompleted Today's Deck items)
app.get('/api/deck', requireDeckAuth, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 5;
    const cards = await getTodaysDeckCards(limit);
    res.json({
      mode: "TODAY'S DECK",
      updatedAt: new Date().toISOString(),
      cards,
    });
  } catch (err) {
    console.error('Error in /api/deck:', err);
    res.status(500).json({ error: err.message });
  }
});

// Multi-mode Ambient Deck JSON endpoint (syncs all WorkFlowy-backed modes)
app.get('/api/decks', requireDeckAuth, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 5;
    const tz = typeof req.query.tz === 'string' && req.query.tz ? req.query.tz : 'America/Chicago';
    const forceRefresh = req.query.refresh === '1';
    const [dailyCards, workflowyCards, doingNowCards, recipeCards, lunchCards, questionCards, flashcardCards] = await Promise.all([
      getDailyCards(tz, forceRefresh),
      getTodaysDeckCards(limit),
      getDoingNowCards(),
      getDinnerRecipeCards(tz),
      getLunchCards(),
      getQuestionCards(),
      getFlashcardCards(),
    ]);
    res.json({
      updatedAt: new Date().toISOString(),
      decks: {
        DAILY: dailyCards,
        "TODAY'S DECK": workflowyCards,
        "DOING NOW": doingNowCards,
        RECIPE: recipeCards,
        LUNCH: lunchCards,
        QUESTION: questionCards,
        FLASHCARD: flashcardCards,
      },
    });
  } catch (err) {
    console.error('Error in /api/decks:', err);
    res.status(500).json({ error: err.message });
  }
});

// Voice-to-WorkFlowy Capture endpoint (accepts raw audio/wav, transcribes via Gemini, creates WorkFlowy bullet)
app.post(
  '/api/capture',
  requireDeckAuth,
  express.raw({ type: 'audio/wav', limit: '3mb' }),
  async (req, res) => {
    try {
      const geminiKey = process.env.GEMINI_API_KEY;
      if (!geminiKey) {
        return res.status(503).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
      }

      if (!req.body || !Buffer.isBuffer(req.body) || req.body.length < 44) {
        return res.status(400).json({ error: 'Missing or invalid audio/wav body.' });
      }

      const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

      const geminiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: 'Transcribe the spoken words in this audio into a clean, concise task or note. Return ONLY the exact transcribed text with no quotes or markdown. If the audio is silent, static, or has no intelligible speech, return an empty string.',
                },
                {
                  inlineData: {
                    mimeType: 'audio/wav',
                    data: req.body.toString('base64'),
                  },
                },
              ],
            },
          ],
        }),
      });

      if (!geminiRes.ok) {
        const errText = await geminiRes.text();
        throw new Error(`Gemini API Error (${geminiRes.status}): ${errText}`);
      }

      const geminiData = await geminiRes.json();
      const transcript = (
        geminiData?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join(' ') || ''
      ).trim();

      if (!transcript) {
        return res.status(422).json({ error: 'Could not transcribe any speech from audio.' });
      }

      const wfRes = await fetch(`${WORKFLOWY_API_BASE}/nodes`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WORKFLOWY_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          parent_id: CAPTURE_ID,
          name: transcript,
          position: 'top',
        }),
      });

      if (!wfRes.ok) {
        const wfErr = await wfRes.text();
        throw new Error(`WorkFlowy Create Error (${wfRes.status}): ${wfErr}`);
      }

      res.json({ ok: true, text: transcript });
    } catch (err) {
      console.error('Error in /api/capture:', err);
      res.status(500).json({ error: err.message });
    }
  }
);

// Extract direct image URL from a WorkFlowy node (supports raw URLs, <a>/<img src>, markdown, Drive links, or s3File)
const extractImageUrl = (node) => {
  const s3 = node?.data?.s3File;
  if (s3 && s3.fileName) {
    if (s3.url) return s3.url;
    if (node.id && s3.fileName) {
      return `https://workflowy.com/file-proxy/${node.id}/${encodeURIComponent(s3.fileName)}`;
    }
  }

  const combined = `${node.name || ''} ${node.note || ''}`;
  const urlMatch = combined.match(/https?:\/\/[^\s"'<>)]+/i);
  if (!urlMatch) return null;

  let url = urlMatch[0];
  // Convert Google Drive viewer links to direct download links
  const driveMatch = url.match(/drive\.google\.com\/file\/d\/([^/]+)/i);
  if (driveMatch) {
    url = `https://drive.google.com/uc?export=download&id=${driveMatch[1]}`;
  }
  return url;
};

// Floyd-Steinberg dither 400x300 grayscale raw buffer -> 15,000-byte 1-bit XBM (LSB-first, 1=white)
let ditherScratch = new Float32Array(400 * 300);
const floydSteinbergToXbm = (grayBuf, w = 400, h = 300) => {
  if (ditherScratch.length < w * h) {
    ditherScratch = new Float32Array(w * h);
  }
  const err = ditherScratch;
  for (let i = 0; i < w * h; i++) err[i] = grayBuf[i];

  const rowBytes = Math.ceil(w / 8); // 50 bytes for w=400
  const xbm = Buffer.alloc(rowBytes * h);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const oldVal = err[idx];
      const newVal = oldVal < 128 ? 0 : 255; // 0 = black, 255 = white
      const qErr = oldVal - newVal;

      // On the RLCD in dark mode, 1 = white/bright pixel, 0 = black/dark pixel
      if (newVal === 255) {
        xbm[y * rowBytes + (x >> 3)] |= (1 << (x & 7));
      }

      if (x + 1 < w) err[idx + 1] += qErr * (7 / 16);
      if (y + 1 < h) {
        if (x > 0) err[idx + w - 1] += qErr * (3 / 16);
        err[idx + w] += qErr * (5 / 16);
        if (x + 1 < w) err[idx + w + 1] += qErr * (1 / 16);
      }
    }
  }
  return xbm;
};

// List & randomly shuffle photo URLs from WorkFlowy Photos node
app.get('/api/photos', requireDeckAuth, async (req, res) => {
  try {
    const children = (await fetchDirectChildren(PHOTOS_ID)).filter(isUncompleted);
    const urls = children.map(extractImageUrl).filter(Boolean);

    // Fisher-Yates shuffle on every reload/refresh
    for (let i = urls.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [urls[i], urls[j]] = [urls[j], urls[i]];
    }

    const selected = urls.slice(0, 20);
    res.json({ count: selected.length, photos: selected });
  } catch (err) {
    console.error('Error in /api/photos:', err);
    res.status(500).json({ error: err.message });
  }
});

// Pick best media URL from an X API media object (lowest-bitrate MP4 for videos/GIFs, or image URL)
const pickXMediaUrl = (m) => {
  if (!m) return null;
  if ((m.type === 'video' || m.type === 'animated_gif') && Array.isArray(m.video_info?.variants)) {
    const mp4s = m.video_info.variants
      .filter((v) => v.content_type === 'video/mp4' && v.url)
      .sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
    if (mp4s.length > 0) return mp4s[0].url;
  }
  return m.media_url_https || null;
};

// Resolve x.com / twitter.com status links to direct media URLs via vxtwitter, with optional X_AUTH_TOKEN/X_CT0 fallback
const resolveMediaUrl = async (rawUrl) => {
  const xMatch = rawUrl.match(/^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/([^/]+)\/status\/(\d+)/i);
  if (!xMatch) return rawUrl;

  const [, user, statusId] = xMatch;
  try {
    const res = await fetch(`https://api.vxtwitter.com/${user}/status/${statusId}`, {
      headers: { 'User-Agent': 'AmbientDeck/1.0' },
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.media_extended) && data.media_extended.length > 0) {
        const m = data.media_extended[0];
        if (m.url) return m.url;
        if (m.thumbnail_url) return m.thumbnail_url;
      }
      if (Array.isArray(data.mediaURLs) && data.mediaURLs.length > 0) {
        return data.mediaURLs[0];
      }
    }
  } catch (e) {
    console.warn('vxtwitter resolve failed:', e.message);
  }

  // Fallback for age-restricted / login-walled posts using session cookies in Render env vars
  const authToken = process.env.X_AUTH_TOKEN;
  const ct0 = process.env.X_CT0;
  if (authToken && ct0) {
    const xHeaders = {
      Authorization: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      Cookie: `auth_token=${authToken}; ct0=${ct0}`,
      'x-csrf-token': ct0,
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };

    try {
      const v1Res = await fetch(
        `https://x.com/i/api/1.1/statuses/show.json?id=${statusId}&include_entities=true&tweet_mode=extended`,
        { headers: xHeaders }
      );
      if (v1Res.ok) {
        const tweet = await v1Res.json();
        const media = tweet?.extended_entities?.media || tweet?.entities?.media;
        if (Array.isArray(media) && media.length > 0) {
          const picked = pickXMediaUrl(media[0]);
          if (picked) return picked;
        }
      }
    } catch (e) {
      console.warn('X v1.1 authenticated resolve failed:', e.message);
    }

    try {
      const gqlId = process.env.X_GQL_QUERY_ID || '2ICD7_8_wA62P5c7w9l4Xg';
      const variables = encodeURIComponent(JSON.stringify({
        tweetId: statusId,
        withCommunity: false,
        includePromotedContent: false,
        withVoice: false,
      }));
      const features = encodeURIComponent(JSON.stringify({
        creator_subscriptions_tweet_preview_api_enabled: true,
        tweetypie_unmention_optimization_enabled: true,
        responsive_web_edit_tweet_api_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        view_counts_everywhere_api_enabled: true,
        longform_notetweets_consumption_enabled: true,
        responsive_web_twitter_article_tweet_consumption_enabled: false,
        tweet_awards_web_tipping_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        standardized_nudges_misinfo: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        responsive_web_graphql_timeline_navigation_enabled: true,
      }));
      const gqlRes = await fetch(
        `https://x.com/i/api/graphql/${gqlId}/TweetResultByRestId?variables=${variables}&features=${features}`,
        { headers: xHeaders }
      );
      if (gqlRes.ok) {
        const gqlData = await gqlRes.json();
        const rawResult = gqlData?.data?.tweetResult?.result;
        const tweet = rawResult?.tweet || rawResult;
        const media = tweet?.legacy?.extended_entities?.media || tweet?.legacy?.entities?.media;
        if (Array.isArray(media) && media.length > 0) {
          const picked = pickXMediaUrl(media[0]);
          if (picked) return picked;
        }
      }
    } catch (e) {
      console.warn('X GraphQL authenticated resolve failed:', e.message);
    }
  }

  return rawUrl;
};

const MAX_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MB cap to protect 512 MB Render RAM
const SHARP_MAX_PIXELS = 4000 * 4000;

let photoLock = Promise.resolve();
const withPhotoLock = (fn) => {
  const run = photoLock.then(fn, fn);
  photoLock = run.catch(() => {});
  return run;
};

const readResponseCapped = async (res, maxBytes = MAX_MEDIA_BYTES) => {
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) {
      res.body.destroy?.();
      const err = new Error('Media exceeds 10 MB limit');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
};

const streamResponseToFileCapped = async (res, destPath, maxBytes = MAX_MEDIA_BYTES) => {
  const fh = await fs.open(destPath, 'w');
  let total = 0;
  try {
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > maxBytes) {
        res.body.destroy?.();
        const err = new Error('Video exceeds 10 MB limit');
        err.statusCode = 413;
        throw err;
      }
      await fh.write(chunk);
    }
  } finally {
    await fh.close().catch(() => {});
  }
};

// Extract up to 16 grayscale 400x300 frames from a video file on disk using single-threaded ffmpeg-static
const extractVideoFramesToXbm = async (tmpIn, fps = 6, maxFrames = 16) => {
  if (!ffmpegPath) throw new Error('ffmpeg-static binary not available');
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpOut = path.join(os.tmpdir(), `ambient_out_${id}.raw`);
  try {
    await execFileAsync(
      ffmpegPath,
      [
        '-y',
        '-threads', '1',
        '-i', tmpIn,
        '-vf', `fps=${fps},scale=400:300:force_original_aspect_ratio=increase,crop=400:300,format=gray`,
        '-frames:v', String(maxFrames),
        '-f', 'rawvideo',
        '-pix_fmt', 'gray',
        tmpOut,
      ],
      { timeout: 25000 }
    );
    const rawBuf = await fs.readFile(tmpOut);
    const frameSize = 400 * 300;
    const frameBuffers = [];
    for (let offset = 0; offset + frameSize <= rawBuf.length && frameBuffers.length < maxFrames; offset += frameSize) {
      frameBuffers.push(floydSteinbergToXbm(rawBuf.subarray(offset, offset + frameSize), 400, 300));
    }
    return frameBuffers;
  } finally {
    await fs.unlink(tmpOut).catch(() => {});
  }
};

// Download, center-crop to 400x300, dither to 1-bit XBM (4-byte header + N * 15,000 bytes)
app.get('/api/photo', requireDeckAuth, async (req, res) => {
  try {
    const rawUrl = req.query.url;
    if (!rawUrl || typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl)) {
      return res.status(400).send('Invalid photo url');
    }

    const out = await withPhotoLock(async () => {
      const targetUrl = await resolveMediaUrl(rawUrl);
      const imgRes = await fetch(targetUrl, {
        headers: { 'User-Agent': 'AmbientDeck/1.0' },
      });
      if (!imgRes.ok) {
        const err = new Error(`Failed to fetch photo (${imgRes.status})`);
        err.statusCode = 502;
        throw err;
      }

      const contentLen = Number(imgRes.headers.get('content-length') || 0);
      if (contentLen > MAX_MEDIA_BYTES) {
        imgRes.body?.destroy?.();
        const err = new Error('Media exceeds 10 MB limit');
        err.statusCode = 413;
        throw err;
      }

      const contentType = (imgRes.headers.get('content-type') || '').toLowerCase();
      const isVideo = contentType.startsWith('video/') || /\.(mp4|mov|webm|m4v)(\?|$)/i.test(targetUrl);

      if (isVideo) {
        const tmpIn = path.join(os.tmpdir(), `ambient_in_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`);
        try {
          await streamResponseToFileCapped(imgRes, tmpIn, MAX_MEDIA_BYTES);
          const fps = 6;
          const frameBuffers = await extractVideoFramesToXbm(tmpIn, fps, 16);
          if (frameBuffers.length === 0) {
            const err = new Error('No video frames extracted');
            err.statusCode = 422;
            throw err;
          }
          const header = Buffer.from([frameBuffers.length, frameBuffers.length > 1 ? fps : 0, 0, 0]);
          return Buffer.concat([header, ...frameBuffers]);
        } finally {
          await fs.unlink(tmpIn).catch(() => {});
        }
      }

      const inputBuf = await readResponseCapped(imgRes, MAX_MEDIA_BYTES);
      const meta = await sharp(inputBuf, { animated: true, limitInputPixels: SHARP_MAX_PIXELS }).metadata();
      const totalPages = meta.pages || 1;

      if (totalPages > 1) {
        const maxFrames = 16;
        const step = Math.max(1, Math.floor(totalPages / maxFrames));
        const frameBuffers = [];

        for (let p = 0; p < totalPages && frameBuffers.length < maxFrames; p += step) {
          const gray = await sharp(inputBuf, { page: p, limitInputPixels: SHARP_MAX_PIXELS })
            .rotate()
            .resize(400, 300, { fit: 'cover', position: 'centre' })
            .grayscale()
            .raw()
            .toBuffer();
          frameBuffers.push(floydSteinbergToXbm(gray, 400, 300));
        }

        const frameCount = frameBuffers.length;
        const fps = 8;
        const header = Buffer.from([frameCount, fps, 0, 0]);
        return Buffer.concat([header, ...frameBuffers]);
      }

      const gray = await sharp(inputBuf, { limitInputPixels: SHARP_MAX_PIXELS })
        .rotate()
        .resize(400, 300, { fit: 'cover', position: 'centre' })
        .grayscale()
        .raw()
        .toBuffer();

      const xbm = floydSteinbergToXbm(gray, 400, 300);
      const header = Buffer.from([1, 0, 0, 0]);
      return Buffer.concat([header, xbm]);
    });

    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Length', String(out.length));
    res.send(out);
  } catch (err) {
    console.error('Error in /api/photo:', err);
    res.status(err.statusCode || 500).send(err.message);
  }
});

// Root GET health check
app.get('/', (req, res) => {
  res.status(200).send('Workflowy MCP Server is active.');
});

app.listen(PORT, () => {
  console.log(`Workflowy MCP Server listening on port ${PORT}`);
});
