# FNO Test Agent

A local website with three parts:

- **Left: settings.** Paste your Claude API key, your F&O address, and your F&O username and password. Nothing is saved: the values live in the page and in the running program's memory, and are gone when you close them.
- **Middle: F&O web view.** Your D365 F&O site, opened in a browser this program controls (Edge or Chrome already on your computer), shown live. You can click and type in it.
- **Right: test agent chat.** Ask for a test case, for example "purchase order end to end". The agent runs the steps in the web view, asks you before any click that saves, confirms or posts, and then writes the test case (steps, data, expected result, actual result, pass/fail). It also generates a **Playwright TypeScript script** (`.spec.ts`) from the steps that worked, so the same test can be re-run with `npx playwright test`. You can download both; they are also saved in the `testcases` folder.

## Try it without any key (demo)

Double-click `start-demo.bat`. It opens the website against a **simulated** F&O site with a **scripted** agent, so you can see the whole flow: press **Open D365**, then **Send**, then **Approve** twice. No Claude key, no D365, no internet needed after the first install.

## Use it for real

1. Double-click `start.bat`. The website opens at http://localhost:4000.
2. On the left, paste your Claude API key and your F&O address, username and password. Press **Open D365**.
3. If Microsoft asks for a verification code, finish it in the web view (click a field, type).
4. Ask for a test case in the chat.

### F&O MCP server (optional)

With MCP connected, the agent can also look up and check F&O data through Microsoft's D365 ERP MCP server (for example verify the purchase order after creating it). MCP cannot sign in with a username and password. It needs a Microsoft Entra app:

1. In Entra ID, register an application. Under Authentication, turn on **Allow public client flows**. Add the delegated permission for Dynamics 365 Finance and Operations and grant consent.
2. In F&O, add the app's client ID on the **Allowed MCP clients** page and enable the MCP server feature.
3. On the left, enter the tenant ID and client ID and press **Connect MCP**. Open the Microsoft link shown, enter the code, and sign in.

The MCP address defaults to your F&O address + `/mcp`. Microsoft's public pages do not state the address, so check it for your environment.

## Host it online (clients use it with no download)

GitHub cannot run this website, because it needs a server that controls a browser. The repository includes what a hosting service needs: a `Dockerfile` and a Render blueprint (`render.yaml`).

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/AukashaKhan/fno-test-agent)

1. Create an account at render.com and press the button above (or New > Blueprint, and pick this repository).
2. Render builds the site and gives it an address like `https://fno-test-agent.onrender.com`.
3. In Render, open the service's **Environment** tab and copy the generated `ACCESS_CODE`. Give your clients the address and that code.
4. A client opens the address, enters the access code, fills in their Claude key and F&O details on the left, and uses it.

In hosted mode (`HOSTED=1`):

- Every visitor has a private session; they cannot see each other's web view, chat or values.
- An access code is required, so strangers cannot use your server.
- The web view only opens addresses ending in `.dynamics.com` (add others with `ALLOWED_D365_HOSTS`).
- Nothing is written to disk. Sessions and their web views close after 30 idle minutes.
- `MAX_BROWSERS` limits how many people can have a web view open at once (default 2). Each one needs roughly 500 MB to 1 GB of memory, and the blueprint uses Render's **free** plan (512 MB, one web view at a time, sleeps after 15 idle minutes and takes about a minute to wake). That is tight for F&O: if the web view crashes or stays blank, change `plan: free` to `plan: standard` in `render.yaml` (2 GB, paid).

Know before you offer it to clients: their F&O password and Claude key pass through your server (encrypted in transit, kept in memory only). Microsoft may also block or challenge sign-ins that come from a data-centre address.

## What has and has not been tested

- Tested: the website, the web view, the agent loop, approvals, and the written test case, all against the simulated site in demo mode. The MCP client was tested against a small stand-in server.
- Tested for hosted mode: private sessions per visitor, the access code, and the address restriction. Not tested: the Docker image and a deployment on Render.
- Not tested: a real D365 F&O site, the Microsoft sign-in auto-fill, the real Claude API, and Microsoft's MCP server with Entra sign-in. Expect the page reading (`snapshot.js`) to need tuning on real F&O screens.

## Things you should know

- **Screen contents go to Claude.** Each step sends the visible controls of the F&O page to the Claude API. Use a sandbox environment first.
- The site only answers on this computer (`localhost`). There is no login for the site itself.
- The web view can only go to your F&O address and Microsoft sign-in pages. If your company signs in through its own page, start with `set EXTRA_ALLOWED_HOSTS=login.yourcompany.com`.
- Deleting is blocked. Tick "Ask me before every click" on the left for extra care.
- To watch the real browser window instead of the embedded view, start with `set HEADLESS=false`.

## Automatic check on GitHub

`.github/workflows/demo-test.yml` runs the demo end to end on every push (and on demand from the **Actions** tab). It saves a screenshot and the written test case as the `demo-run` download on the run's page. It checks that the code works; it does not host the website.

## Online demo

`pages-demo/index.html` is a browser-only demo (simulated F&O site, scripted agent, no keys) published with GitHub Pages from the `gh-pages` branch: https://aukashakhan.github.io/fno-test-agent/

It shows how the website works. It cannot reach a real D365 or Claude; for that, run the real version on your computer with `start.bat`.
