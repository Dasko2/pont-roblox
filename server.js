import express from "express";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const KEY = process.env.BRIDGE_KEY;
if (!KEY || KEY.length < 24) throw new Error("BRIDGE_KEY manquante ou trop courte (24 caractères minimum)");

const queue = [];              // commandes en attente du plugin
const pending = new Map();     // id -> resolve
let waiting = null;            // long poll du plugin

function validKey(k) {
  const a = Buffer.from(String(k ?? "")), b = Buffer.from(KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

function flush() {
  if (waiting && queue.length) {
    const send = waiting;
    waiting = null;
    send(queue.shift());
  }
}

function callStudio(action, args) {
  return new Promise((resolve) => {
    const id = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      const i = queue.findIndex((c) => c.id === id);
      if (i >= 0) queue.splice(i, 1);
      resolve({ ok: false, result: "Pas de réponse de Studio. Vérifie que le plugin est activé. Si la commande était déjà reçue, vérifie le jeu avant de réessayer." });
    }, 30000);
    pending.set(id, (r) => { clearTimeout(timer); pending.delete(id); resolve(r); });
    queue.push({ id, action, args });
    flush();
  });
}

function buildMcp() {
  const mcp = new McpServer({ name: "roblox-studio", version: "1.1.0" });
  const path = z.string().describe("Chemin depuis la racine, ex : Workspace.Dossier.Part");
  const add = (name, description, shape) =>
    mcp.tool(name, description, shape, async (args) => {
      const r = await callStudio(name, args);
      return { content: [{ type: "text", text: String(r.result) }], isError: !r.ok };
    });
  add("list_children", "Liste les enfants d'un objet du jeu", { path });
  add("read_script", "Lit le code d'un script", { path });
  add("write_script", "Remplace tout le code d'un script existant", { path, source: z.string() });
  add("create_script", "Crée un script", {
    parent: path, name: z.string(),
    class_name: z.enum(["Script", "LocalScript", "ModuleScript"]), source: z.string(),
  });
  add("create_part", "Crée une Part ancrée dans Workspace", {
    name: z.string(),
    position: z.array(z.number()).length(3),
    size: z.array(z.number().positive()).length(3),
    color: z.array(z.number().min(0).max(255)).length(3).optional(),
  });
  mcp.tool("search_models", "Cherche des modèles dans le Creator Store (Workshop) de Roblox", { query: z.string() }, async ({ query }) => {
    try {
      const res = await fetch("https://apis.roblox.com/toolbox-service/v2/assets:search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ searchCategoryType: "Model", query, maxPageSize: 10 }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await res.text();
      if (!res.ok) return { content: [{ type: "text", text: `Erreur ${res.status} : ${body.slice(0, 500)}` }], isError: true };
      let text = body;
      try {
        const list = JSON.parse(body).creatorStoreAssets;
        if (list) text = JSON.stringify(list.map((a) => ({
          id: a.asset?.id, nom: a.asset?.name, scripts: a.asset?.hasScripts,
          createur: a.creator?.name, verifie: a.creator?.verified, votes: a.voting,
        })));
      } catch {}
      return { content: [{ type: "text", text: text.slice(0, 8000) }] };
    } catch (e) {
      return { content: [{ type: "text", text: "Recherche impossible : " + e.message }], isError: true };
    }
  });
  add("insert_model", "Insère un modèle du Creator Store dans le jeu et supprime tous ses scripts", {
    asset_id: z.number().int().positive(), parent: path, name: z.string(),
  });
  add("run_code", "Exécute du code Luau dans Studio (mode édition). Utiliser print ou return pour obtenir un résultat", { code: z.string() });
  add("edit_script", "Remplace un passage unique d'un script sans réécrire tout le fichier", {
    path, old_text: z.string().min(1), new_text: z.string(),
  });
  return mcp;
}

const app = express();
app.use(express.json({ limit: "2mb" }));
app.get("/", (_req, res) => res.send("Pont Roblox en ligne"));

app.post("/mcp/:key", async (req, res) => {
  if (!validKey(req.params.key)) return res.sendStatus(404);
  const mcp = buildMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); mcp.close(); });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all("/mcp/:key", (_req, res) => res.sendStatus(405));

app.get("/plugin/poll", (req, res) => {
  if (!validKey(req.get("x-key"))) return res.sendStatus(401);
  if (waiting) waiting(null);
  let timer;
  const send = (cmd) => {
    clearTimeout(timer);
    if (cmd) res.json(cmd); else res.sendStatus(204);
  };
  waiting = send;
  timer = setTimeout(() => { if (waiting === send) waiting = null; send(null); }, 20000);
  res.on("close", () => { clearTimeout(timer); if (waiting === send) waiting = null; });
  flush();
});

app.post("/plugin/result", (req, res) => {
  if (!validKey(req.get("x-key"))) return res.sendStatus(401);
  pending.get(req.body.id)?.(req.body);
  res.json({ received: true });
});

app.listen(process.env.PORT || 3000, () => console.log("Pont prêt"));
