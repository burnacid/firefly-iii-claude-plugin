# Firefly III plugin for Claude Code

Connects Claude to your self-hosted [Firefly III](https://www.firefly-iii.org/), so you can ask about spending, budgets, balances and bills. It can also make monthly and yearly reviews, and record or edit transactions if you allow that.

This is an unofficial community plugin. It is not made or endorsed by the Firefly III project or by Anthropic.

## Install

You need Node.js 18 or later, Claude Code 2.1.271 or later, and a Firefly III instance that your computer can reach. Tested with Firefly III 6.7.17 and 6.7.24.

```
claude plugin marketplace add burnacid/firefly-iii-claude-plugin
claude plugin install firefly-iii@burnacid-plugins
```

Create a token in Firefly III under **Options > Profile > OAuth > Personal Access Tokens**. Then open `claude` in a terminal, run `/plugin`, choose the plugin and fill in its options. Restart Claude Code afterwards.

| Option | Value |
| :- | :- |
| URL | Base URL of your instance, such as `https://firefly.example.com` |
| Personal access token | The token you created. Claude Code keeps it in its credential store |
| Access mode | `read-only` (default), `read-write` or `full` |

Do not paste the token in a chat with Claude.

<details><summary>Set the options from a script instead</summary>

PowerShell 7:

```powershell
@{url='https://firefly.example.com'; token=(Read-Host 'Token' -MaskInput)} | ConvertTo-Json -Compress | claude plugin configure firefly-iii@burnacid-plugins --values-stdin
```

macOS and Linux (bash or zsh):

```bash
printf 'Token: '; read -rs T; echo; printf '{"url":"https://firefly.example.com","token":"%s"}' "$T" | claude plugin configure firefly-iii@burnacid-plugins --values-stdin; unset T
```

Add `access_mode` to the same values to change the mode.

</details>

## Use

Ask in your own words, for example:

- How much did we spend on groceries last month?
- Which transactions from last month have no category?
- Make a review of November.

## Monthly and yearly reviews

Ask for one ("make a review of November") or run the skill:

```
/firefly-iii:firefly-review 2026-11
/firefly-iii:firefly-review 2026
```

Claude first asks which accounts to include: all, only shared, only your own, or a selection. Name them in your request to skip the question.

The result is one HTML file with income, spending by category, transfers, balances, the largest expenses and a comparison with the previous period. Shared accounts (role "Shared asset account" in Firefly III) become a separate part. The page is not written when the figures do not add up. Reviews only read, so `read-only` mode is enough.

## Access modes

- `read-only`: only GET requests. Write tools do not exist.
- `read-write`: adds creating and updating.
- `full`: adds deleting single objects.

Firefly III tokens have no read-only scope: the token itself can always write. The mode is enforced by this plugin, not by Firefly III. The bulk destroy and purge endpoints are unreachable in every mode.

## Privacy

The plugin talks only to the Firefly III address you set. It collects nothing and has no telemetry. Whatever Claude reads through it, including transactions, becomes part of your conversation with Claude and is handled like the rest of that conversation. Review pages are saved on your computer and contain your financial data, so be careful where you share them.

## Update

```
claude plugin marketplace update burnacid-plugins
claude plugin update firefly-iii@burnacid-plugins
```

## Problems

Open an [issue](https://github.com/burnacid/firefly-iii-claude-plugin/issues). Leave out tokens, account numbers and real transactions.

## Development

Run these in the `firefly-iii` folder:

```
npm install
npm run build
npm test
```

`dist/server.mjs` is a self-contained bundle and must be rebuilt after changes to `src/`. The integration tests (`npm run test:integration`) write data, need `TEST_FIREFLY_URL` and `TEST_FIREFLY_TOKEN`, and refuse any host other than localhost.

## Licence

[MIT](LICENSE). The licences of bundled packages are in `firefly-iii/dist/THIRD-PARTY-LICENSES.txt`.
