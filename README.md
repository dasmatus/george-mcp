# george-mcp

Read-only MCP server for your own Slovenská sporiteľňa (George) accounts. Unofficial, not made by the bank.

SLSP only opens its API to licensed providers, so this goes through [Enable Banking](https://enablebanking.com), a licensed one that is free for accounts you link yourself. The server has no payment code.

## Set up Enable Banking (once)

1. Sign up at enablebanking.com and open **API applications** in the control panel.
2. Add an application: environment **Production**, key generated in the browser, redirect URL `https://localhost/george-mcp`. The privacy and terms URLs can be placeholders.
3. Keep the `.pem` file that downloads, and note the application ID.
4. Press **Link accounts** and approve in George. The application should then show as active and restricted.

## Install

**Claude Desktop:** download [`george-mcp.mcpb`](https://dasmatus.github.io/george-mcp/) and open it with Claude Desktop, then enter the application ID and pick the `.pem` file.

**Claude Code:** needs Node 20.3 or later.

```sh
npm ci && npm run build
claude mcp add george --scope user \
  -e GEORGE_APP_ID=<application-id> -e GEORGE_KEY_FILE=/absolute/path/key.pem \
  -- node "$PWD/dist/server.mjs"
```

**Nix:** `nix build` gives `result/bin/george-mcp`; use that instead of `node …`.

Then ask Claude to connect George. It gives you a page on your own computer that walks you through the approval. The page you land on afterwards does not load. That is expected; copy its address into the first page.

## Good to know

- Consent lasts up to 180 days, then you connect again.
- The bank allows about 4 background reads a day, so data is reused for 6 hours.
- SLSP usually sends card payments without the merchant, so they show as "Unknown". If round-ups (Drobné bokom) are on, the merchant is taken from the matching round-up transfer. Totals by month are not affected.
- The longest history the bank offers is read right after you connect. Later reads cover the last 89 days and are merged in.
- Balances, transactions and the session ID are stored unencrypted in `~/.george-mcp`, readable only by your user.
- Whatever Claude looks up is sent to Claude. Your own and other people's IBANs are shortened first.
- `george_disconnect` revokes the consent and deletes the stored data.

## Settings

| Variable | Meaning |
|---|---|
| `GEORGE_APP_ID` | Enable Banking application ID |
| `GEORGE_KEY_FILE` | Path to the private key |
| `GEORGE_REDIRECT_URL` | Only if you registered a different redirect URL |
| `GEORGE_DATA_DIR` | Storage folder, default `~/.george-mcp` |

`npm test` runs the suite against a fake bank.
