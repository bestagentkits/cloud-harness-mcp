---
title: Connect Google Antigravity to Cloud Harness MCP
description: Adding Cloud Harness MCP into Google Antigravity IDE.
---

# Google Antigravity

## Configuration

1. In Antigravity, open the **MCP Servers** panel.
2. Click **Add Server Configuration**.
3. Set the endpoint:
   - **URL:** `https://api.harness.zuey.me/mcp?profile=core` (`?profile=core` lists a short core tool set plus `tools_discover`, which finds every other tool; drop it to list all tools.)
   - **Headers:** `Authorization: Bearer <YOUR_DASHBOARD_API_KEY>`
4. Confirm connectivity and ensure tools are active in your workspace sessions.
