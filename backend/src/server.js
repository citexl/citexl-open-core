import "dotenv/config";
import express from "express";
import cors from "cors";
import { migrate, hasDatabase } from "./db/index.js";
import { attachUser } from "./middleware/session.js";
import { authRouter, oidcCallback } from "./routes/auth.js";
import { redirectUri, PROVIDERS } from "./lib/oidc.js";
import { accountRouter } from "./routes/account.js";
import { projectsRouter } from "./routes/projects.js";
import { apiKeysRouter } from "./routes/api-keys.js";
import { adminRouter } from "./routes/admin.js";
import { startV1 } from "./v1/index.js";
import { roleOf, servesHttp } from "./v1/core/role.js";

const app = express();
const PORT = process.env.PORT || 4322;
const allowedOrigin = process.env.ALLOWED_ORIGIN || "http://localhost:4321";

app.use(cors({ origin: allowedOrigin, credentials: true }));
app.use(express.json());
app.use(attachUser);

app.get("/health", (req, res) => res.json({ ok: true, database: hasDatabase(), role: roleOf(), edition: "open-core" }));

if (!servesHttp()) app.use((req, res) => res.status(404).json({ error: "This instance runs background jobs only." }));

app.use("/api", (req, res, next) => {
  const write = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  if (write && req.user?.org_role === "viewer" && !req.path.startsWith("/auth/")) {
    return res.status(403).json({ error: "Viewers can look but not change anything. Ask an owner or admin for a member role." });
  }
  next();
});

app.use("/api/auth", authRouter);
app.use("/api/account", accountRouter);
for (const provider of Object.keys(PROVIDERS)) {
  const alias = new URL(redirectUri(provider)).pathname;
  if (alias !== `/api/auth/${provider}/callback`) app.get(alias, oidcCallback(provider));
}
app.use("/api/projects", projectsRouter);
app.use("/api/api-keys", apiKeysRouter);
app.use("/api/admin", adminRouter);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error." });
});

async function start() {
  if (hasDatabase()) {
    try {
      await migrate();
      console.log("Database migrated.");
    } catch (err) {
      console.error("Migration failed:", err.message);
    }
  } else {
    console.warn("DATABASE_URL is not set — auth and project persistence are disabled.");
  }
  await startV1(app);
  app.listen(PORT, () => {
    console.log(`CiteXL Open Core backend listening on :${PORT} (CORS origin: ${allowedOrigin})`);
  });
}

start();
