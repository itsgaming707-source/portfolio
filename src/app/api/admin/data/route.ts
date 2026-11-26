import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import defaultData from "@/data/portfolioData.json";
import { PortfolioData } from "@/types/portfolio";
import { getPortfolioData, savePortfolioData } from "@/lib/portfolioData";

// ─── Auth ────────────────────────────────────────────────────────────────────
const AUTH_COOKIE_NAME = "portfolio_admin_token";
const SESSION_SECRET = "portfolio-admin-session-authenticated-key";

async function isAuthenticated(): Promise<boolean> {
  const cookieStore = await cookies();
  const token = cookieStore.get(AUTH_COOKIE_NAME)?.value;
  return token === SESSION_SECRET;
}

// ─── GitHub Config (server-side only — never sent to client) ─────────────────
const GH_OWNER  = process.env.GITHUB_OWNER;
const GH_REPO   = process.env.GITHUB_REPO;
const GH_BRANCH = process.env.GITHUB_BRANCH || "main";
const GH_PATH   = process.env.GITHUB_FILE_PATH || "src/data/portfolioData.json";
const GH_TOKEN  = process.env.GITHUB_TOKEN;

const GH_API_BASE = "https://api.github.com";

/** True when all four required GitHub env vars are present. */
function githubConfigured(): boolean {
  return Boolean(GH_OWNER && GH_REPO && GH_TOKEN);
}

// ─── GitHub Contents API helpers ─────────────────────────────────────────────

interface GitHubFileResponse {
  sha: string;
  content: string; // base64-encoded
  encoding: string;
}

/**
 * Fetch the current file from GitHub so we can read its SHA.
 * Required by the Contents API PUT to avoid overwrite conflicts.
 */
async function getGitHubFile(): Promise<GitHubFileResponse> {
  const url = `${GH_API_BASE}/repos/${GH_OWNER}/${GH_REPO}/contents/${GH_PATH}?ref=${GH_BRANCH}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "portfolio-cms/1.0",
    },
    cache: "no-store",
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub GET failed (${res.status}): ${body}`);
  }

  return res.json() as Promise<GitHubFileResponse>;
}

/**
 * Commit updated portfolioData.json to GitHub.
 * Uses the SHA from the current file to prevent accidental overwrite.
 */
async function commitToGitHub(data: PortfolioData, currentSha: string): Promise<void> {
  const url = `${GH_API_BASE}/repos/${GH_OWNER}/${GH_REPO}/contents/${GH_PATH}`;

  const contentJson = JSON.stringify(data, null, 2);
  // GitHub Contents API requires base64-encoded content
  const contentBase64 = Buffer.from(contentJson, "utf-8").toString("base64");

  const body = {
    message: `chore: update portfolio data via Admin CMS [${new Date().toISOString()}]`,
    content: contentBase64,
    sha: currentSha,         // Required to update an existing file; prevents blind overwrite
    branch: GH_BRANCH,
  };

  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "portfolio-cms/1.0",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`GitHub PUT failed (${res.status}): ${errBody}`);
  }
}

// ─── GET ─────────────────────────────────────────────────────────────────────
// Priority: GitHub (live) → local file → build-time static fallback
export async function GET() {
  // 1. Try GitHub Contents API (production: always reflects latest commit)
  if (githubConfigured()) {
    try {
      const file = await getGitHubFile();
      // GitHub returns content as base64 with line breaks; strip them before decoding
      const decoded = Buffer.from(
        file.content.replace(/\n/g, ""),
        "base64"
      ).toString("utf-8");
      const json = JSON.parse(decoded) as PortfolioData;
      return NextResponse.json(json);
    } catch (err) {
      console.error("[GET /api/admin/data] GitHub fetch failed:", err);
      // Fall through to local file
    }
  }

  // 2. Local file (local dev without env vars / self-hosted)
  try {
    const localData = getPortfolioData();
    return NextResponse.json(localData);
  } catch (_) {}

  // 3. Last resort: build-time snapshot bundled at deploy time
  return NextResponse.json(defaultData);
}

// ─── POST ────────────────────────────────────────────────────────────────────
// Save & Publish: commits data to GitHub → Vercel Git integration redeploys
export async function POST(request: NextRequest) {
  // ── Auth ──
  const authed = await isAuthenticated();
  if (!authed) {
    return NextResponse.json(
      { success: false, message: "Unauthorized. Please log in." },
      { status: 401 }
    );
  }

  // ── Parse body ──
  let data: PortfolioData;
  try {
    data = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, message: "Invalid JSON in request body." },
      { status: 400 }
    );
  }

  // ── Validate shape ──
  if (
    !data ||
    typeof data !== "object" ||
    !data.profile ||
    typeof data.profile.name !== "string" ||
    !data.profile.name.trim()
  ) {
    return NextResponse.json(
      { success: false, message: "Invalid portfolio data: profile.name is required." },
      { status: 400 }
    );
  }

  // ── Path A: GitHub Contents API (production on Vercel) ──
  if (githubConfigured()) {
    // Step 1: Fetch current file SHA — prevents accidental overwrite / conflict
    let currentSha: string;
    try {
      const existing = await getGitHubFile();
      currentSha = existing.sha;
      console.log(`[POST /api/admin/data] Got GitHub SHA: ${currentSha.slice(0, 8)}…`);
    } catch (err) {
      console.error("[POST /api/admin/data] Could not fetch current GitHub file:", err);
      return NextResponse.json(
        {
          success: false,
          message:
            "Could not read current file from GitHub. Check GITHUB_OWNER, GITHUB_REPO, GITHUB_FILE_PATH, and GITHUB_TOKEN.",
        },
        { status: 502 }
      );
    }

    // Step 2: Commit updated JSON to GitHub
    try {
      await commitToGitHub(data, currentSha);
      console.log("[POST /api/admin/data] Committed to GitHub successfully.");
    } catch (err) {
      console.error("[POST /api/admin/data] GitHub commit failed:", err);
      // Extract a safe, non-credential message
      const errStr = String(err);
      const safeMsg = errStr.includes("409")
        ? "Conflict: the file was updated by someone else. Reload and try again."
        : errStr.includes("401") || errStr.includes("403")
        ? "GitHub authentication failed. Check GITHUB_TOKEN permissions (needs repo scope)."
        : errStr.includes("404")
        ? "File not found on GitHub. Check GITHUB_FILE_PATH and GITHUB_BRANCH."
        : "GitHub commit failed. Check server logs for details.";
      return NextResponse.json({ success: false, message: safeMsg }, { status: 502 });
    }

    // Step 3: Revalidate Next.js cache so the public site reads fresh data
    try { revalidatePath("/"); }     catch (_) {}
    try { revalidatePath("/admin"); } catch (_) {}

    return NextResponse.json({
      success: true,
      message:
        "Portfolio committed to GitHub! Vercel is redeploying — changes will be live in ~30–60 seconds.",
    });
  }

  // ── Path B: Local file system (local dev, no env vars) ──
  try {
    const saved = savePortfolioData(data);
    if (!saved) {
      console.error("[POST /api/admin/data] savePortfolioData() returned false.");
      return NextResponse.json(
        {
          success: false,
          message:
            "Could not write to local file. Check write permissions on src/data/portfolioData.json.",
        },
        { status: 500 }
      );
    }

    try { revalidatePath("/"); } catch (_) {}

    return NextResponse.json({
      success: true,
      message:
        "Saved locally (dev mode). Set GITHUB_OWNER / GITHUB_REPO / GITHUB_TOKEN in Vercel for production persistence.",
    });
  } catch (err) {
    console.error("[POST /api/admin/data] Local save error:", err);
    return NextResponse.json(
      {
        success: false,
        message:
          "Save failed. Configure GITHUB_OWNER, GITHUB_REPO, GITHUB_FILE_PATH, and GITHUB_TOKEN in Vercel Environment Variables.",
      },
      { status: 500 }
    );
  }
}
