---
name: cc-dispatch-gcp-setup
description: >-
  Walks an operator step-by-step through choosing or creating a Google account, creating a
  dedicated Google Cloud (GCP) project for an organization, enabling billing (required for
  Secret Manager), and verifying readiness before running cc-dispatch-works-setup. Use when
  the user asks how to set up a GCP project, needs a GCP Project ID with billing enabled, or
  invokes /cc-dispatch-gcp-setup.
---

# Skill: Google Account & GCP Project Setup (`cc-dispatch-gcp-setup`)

Use this skill to walk an operator step-by-step through preparing the **Google account** and **GCP Project ID (with billing enabled)** needed by `cc-dispatch-works-setup` for a single organization. Keep every explanation in plain, jargon-free English and walk through one step at a time (waiting for the user to confirm each step if they are doing it live).

---

## Hard Security Rule
- **NEVER ask the user for passwords, credit card details, or API tokens/secrets.** Everything in this walkthrough happens directly in the user's own browser on Google Cloud Console.

---

## Opening Context (Plain Language)

Start by setting clear, reassuring expectations (and clearing up the word "project" right away):
- **The only manual setup (~5–6 minutes total):** Creating your GCP Project + Billing here (~2 min in your browser), ensuring you have a Railway Workspace for `<works>` (~1 min — default account-level workspace is fine if this is your first/only Works in Railway, otherwise create a dedicated `<works>` workspace), and entering your Cloudflare/Railway/GitHub tokens into our local terminal setup script (`works-setup-gsm.sh`, ~2–3 min) are the **only** manual steps. They stay manual on purpose so passwords, billing details, and raw API keys **never** pass through an AI chat. Once your Secret Manager vault is populated, your Works Admin agent automates everything else (Dashboard deploy, D1 database, encrypted secret sync, tunnels, DNS, and Crew provisioning).
- **One vault for this organization's entire Works:** Even though Google Cloud calls its container a **"Project"**, you are only creating **one** Google Cloud Project for this organization—not one per app or repository.
- **How sessions use it:** Your **Works Admin** session manages this organization's Works (secrets, org setup, fleet status, provisioning), and you'll open a **separate Superintendent (Super) session** for each Project and its isolated Claude Code Crews on Railway. All of them read credentials safely from this single org vault.
- **Complete isolation:** This Google Cloud vault belongs exclusively to this organization—no secrets, accounts, containers, or project data are ever shared with any other organization.
- **Why billing is required & what it costs:** Google requires a billing account attached before Secret Manager can be turned on, **but** usage here is tiny—Google's free tier includes 6 active secret versions and 10,000 reads/month free, and above that it's roughly \$0.06/secret/month (pennies). We'll also include an optional 30-second step to set a \$5/month budget alert for peace of mind.

Ask the operator:
> **Which organization's Works are we setting this up for, and do you already have a Google account (e.g. a Google Workspace email for this org) you want to use?**

---

## Step 1: Sign In to Google Cloud Console
- **Best choice for teams:** Use a **Google Workspace** account belonging to that organization (makes sharing Secret Manager access with teammates easy later).
- **Solo or no Workspace yet:** Use any dedicated or existing Google account.
- **Sign in to Google Cloud Console:** Open https://console.cloud.google.com/ (Secret Manager lives at https://console.cloud.google.com/security/secret-manager) and glance at the **profile icon in the top-right corner** to make sure you're signed into **this** Works' Google account (not a personal account by mistake).

---

## Step 2: Create a Dedicated GCP Project (and Copy Its Project ID)

Guide the user to https://console.cloud.google.com/projectcreate:
1. **Project name:** Pick something clear like `<works>-cc-dispatch` (for example, `acme-cc-dispatch`).
2. **Project ID:** Look directly underneath the Project name field—Google auto-generates a globally unique **Project ID** (lowercase letters, numbers, and hyphens, e.g. `acme-cc-dispatch-4821`). They can click **Edit** to customize it now, because **Project ID cannot be changed after creation**.
3. **Organization / Location (if shown):** Select the organization's domain if using Google Workspace, or leave as *No organization* for a standalone Google account.
4. Click **Create** and wait ~15 seconds for the project to appear, then click **Select Project** in the notification banner.
5. Have the user note down the exact **Project ID** (not the display name—the lowercase ID with hyphens).

---

## Step 3: Enable Billing on the Project

Guide the user to https://console.cloud.google.com/billing/linkedaccount (confirming the new project is selected in the top-left project dropdown):
- **If a billing account already exists for this org:** Click **Link a billing account** → choose the org's billing account → click **Set account**.
- **If this is the org's first GCP project:** Click **Manage billing accounts** → **Create account** → enter billing profile & payment method → return to https://console.cloud.google.com/billing/linkedaccount and link it to the new project.
- *(Optional, recommended)* **Set a \$5/month budget alert** at https://console.cloud.google.com/billing/budgets (**Create budget** → select this project → target amount \$5 → email alerts at 50%/90%/100%).

---

## Step 4: Verify Secret Manager Can Be Enabled (Optional Browser Check)

Let the user know:
- Our next step (**Stage 2**, running `works-setup-gsm.sh` in your local terminal) will enable the Secret Manager API automatically, **or** they can test right now that billing is active by opening https://console.cloud.google.com/apis/library/secretmanager.googleapis.com (with the new project selected in the top-left) and clicking **Enable** (then view secrets anytime at https://console.cloud.google.com/security/secret-manager).
- **If an IT admin created the project instead of the user**, they only need these IAM roles on the project:
  - For initial setup: **Secret Manager Admin** (`roles/secretmanager.admin`) — plus **Service Usage Admin** (`roles/serviceusage.serviceUsageAdmin`) if the Secret Manager API isn't enabled yet.
  - For day-to-day operators later: **Secret Manager Secret Accessor** (`roles/secretmanager.secretAccessor`) on the secret(s) they should access.

---

## Step 5: Confirm Readiness & Hand Off to `cc-dispatch-works-setup`

Ask the user to confirm they have these three items ready (none of these are secret):
1. **Google account email** for this Works
2. **GCP Project ID** (lowercase, e.g. `acme-cc-dispatch-4821`)
3. **Billing enabled** on that project

Once confirmed, summarize their ready-to-use values cleanly and tell them:
> **Your Google Cloud project is ready!** You can now continue into **Stage 2 (`cc-dispatch-works-setup`)** and pass `<gcp-project-id>` when our local setup script prompts you.
