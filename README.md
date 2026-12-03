# HubSpot custom code actions

A searchable, version-controlled copy of every **custom code workflow action** in our HubSpot portal, with a plain-English description of each and the workflow it lives in.

**Start at [CATALOG.md](CATALOG.md)** - one table: workflow, on/off, what the code does, owner, link to the code.

## How it stays up to date

HubSpot is the source of truth. A GitHub Action (`.github/workflows/sync.yml`, see setup step 2) runs **every hour** (and on demand), reads all workflows through HubSpot's API (read-only), and commits any changes here. Git history then shows who/when code changed. HubSpot has no "workflow changed" notification, so this is hourly rather than instant; to refresh now, go to the **Actions** tab > *Sync HubSpot custom code* > **Run workflow**.

Changes made in this repo do **not** go back to HubSpot. Edit code in HubSpot as usual.

## Layout

| Path | What | Who edits |
|---|---|---|
| `CATALOG.md`, `catalog.json` | Generated overview | Nobody (auto) |
| `workflows/<id>-<name>/action-<id>.js` | The code, exactly as in HubSpot | Nobody (auto) |
| `workflows/<id>-<name>/workflow.json` | Workflow name, on/off, object type, runtime, secret names | Nobody (auto) |
| `descriptions/<workflowId>_<actionId>.md` | What the action does, inputs, owner, gotchas | **You / the team** |

When a new custom code action appears, the sync creates a description stub with `TODO`s. Fill it in (GitHub's pencil icon works fine) and the catalog picks it up on the next sync. Actions without a description show **needs description** in the catalog.

## One-time setup

1. **Create a read-only HubSpot token.** HubSpot > Settings > Integrations > Private Apps (or Service Keys) > Create. Give it only the `automation` scope. Copy the token.
2. **Create a private GitHub repo** and push this folder to it (private matters: code reveals object names, property names and logic). Then, in the repo on github.com, create the folder path `.github/workflows/` by moving `github-actions/sync.yml` there (on github.com: open the file > pencil icon > change the file name box to `.github/workflows/sync.yml` > Commit). It couldn't be placed there directly because that folder is write-protected from Claude's tools.
3. **Add the token to GitHub.** Repo > Settings > Secrets and variables > Actions > New repository secret. Name: `HUBSPOT_TOKEN`.
4. Repo > Actions > *Sync HubSpot custom code* > **Run workflow**. Within a minute the code and catalog appear.

Set a repo variable `HUBSPOT_PORTAL_ID` only if the portal isn't 50463701.

## Running it by hand

```
HUBSPOT_TOKEN=pat-xxxx node scripts/sync-hubspot.mjs
```

Needs Node 18+. No packages to install.

## Notes

- Secrets used by actions appear **by name only** (HubSpot never returns their values).
- If the same code is pasted into several workflows, the catalog lists them under "Same code used in more than one workflow".
- If a workflow is deleted in HubSpot, its code folder disappears on the next sync (git history keeps it); its description file is kept.
