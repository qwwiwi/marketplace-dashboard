# Porting an upstream release

This repository is the white label of a private product, called «upstream» here. Upstream keeps
moving; this guide brings its next release over. `scripts/upstream-port.ts` does the mechanical
part, a short list below is done by hand.

The script and this guide are public. The names, domains and ids of upstream are not: they live in
a local file that git ignores.

## What you need

- a local clone of upstream. It is only read (`git ls-tree`, `git cat-file`), nothing is checked
  out in it;
- two refs of it: **from** – what was ported last time, **to** – the new release;
- the mapping file `upstream-map.local.json` in the root of this repository, or anywhere else with
  `--map FILE`. Keep it, and the last ported ref, in a private place.

## The mapping file

```json
{
  "rules": [
    ["acme\\.example\\.org", "g", "mpdash.example.com"],
    ["ACME_", "g", "MPDASH_"],
    ["acme", "g", "mpdash"],
    ["\\bak_", "g", "mpd_"],
    ["\\bAcmeBrand\\b", "g", "DemoBrand"],
    ["docs/plan/MIGRATIONS\\.md", "g", "docs/MIGRATIONS.md"],
    [" \\(issue \\d+\\)", "g", ""]
  ],
  "forbidden": ["acme", "\\bak_", "\\bJane Doe\\b"]
}
```

(The names are invented.)

- `rules` – `[regular expression, flags, replacement]`, JavaScript syntax. They run in the order of
  the list on file contents and on file paths, so the longer name goes first: the domain before
  the bare product name.
- `forbidden` – regular expressions, case ignored. One match in a file to be written – in its
  content or its name – stops the whole merge before anything is written. Put here what the rules
  must have removed: names of people, message numbers, account ids. The script never prints the
  text that matched.

What the rules have to cover, as in the first derivation:

| Upstream | Here |
|---|---|
| prefix of environment variables, headers, containers, database roles | `MPDASH_`, `X-Mpdash-`, `mpdash` |
| package scope | `@mpdash/` |
| prefix of REST API keys | `mpd_` |
| domains | `mpdash.example.com`, `mpdash-mcp.example.com` |
| brand and article numbers in fixtures | `DemoBrand`, invented numbers |
| dates of real keys, ids of real reports | invented values |
| the migration list | `docs/MIGRATIONS.md` |
| references to reviews, issues, messages, incidents in comments | removed |

Names and colours a user sees come from `brand.json`, not from the mapping.

## Steps

1. **Check the mapping.** Against the ref ported last time, nothing but the white label's own
   changes may differ:

   ```
   node scripts/upstream-port.ts compare --repo ../upstream --from LAST --to NEW apps/worker db packages
   ```

   `differs` – changed here on purpose or a rule is missing, `missing` – not taken over.

2. **Number the new migrations.** Upstream and this repository number their migrations
   independently. Add every new upstream file to `scripts/upstream-migrations.json` with the next
   free number here (last line of `docs/MIGRATIONS.md`), in the upstream order. The script renames
   the file and the references to its number in the text, and refuses to merge while a number is
   missing.

3. **Merge**, all or only some paths:

   ```
   node scripts/upstream-port.ts merge --repo ../upstream --from LAST --to NEW apps/worker db packages
   ```

   Every file is a three-way merge: the renamed `LAST` is the base, the file here and the renamed
   `NEW` are the two sides. Output per file:

   | Word | Meaning |
   |---|---|
   | `merged`, `added`, `deleted` | done |
   | `CONFLICT` | conflict markers in the file, or not written: deleted on one side and changed on the other, a binary file changed on both, a symbolic link |
   | `FORBIDDEN path:line`, `FORBIDDEN path (binary)` | a name the rules did not remove; nothing was written |
   | `FORBIDDEN file name, upstream blob ID` | the same in a file name; `git ls-tree -r NEW`, searched for ID, shows it |
   | `published` | a migration that exists here: never touched, even when it differs |
   | `removed-here` | this repository deleted the file: it stays deleted |

   Exit code 1 – there are conflicts or forbidden names, 2 – nothing was written because of wrong
   usage, a migration without a number, uncommitted files or a destination that leaves the
   repository (`..`, `.git`, a symbolic link on the way).

   A merge starts from a clean tree: changed, untracked or ignored files in scope stop it, because
   git could not bring them back. `--allow-dirty` merges into them all the same. The executable bit
   is merged like the content: a change made here stays.

   After `FORBIDDEN` add a rule and run the merge again. A passage only a person can rewrite also
   gets a rule, with a neutral replacement to reword afterwards. Do not repeat a merge over paths that are already cleaned by
   hand: files added by it would conflict with themselves.

4. **Resolve conflicts.** For money and data logic the upstream behaviour wins: it runs in
   production. For branding, deployment and documentation the text here wins.

   These parts of the web differ from upstream on purpose, keep them:
   - `components/logo.tsx` draws the image of `brand.json`; upstream has its logo as SVG there and in
     `public/brand/`;
   - `Shell` and the pages take the name from `brand.name`, the light colours from `brandCss`;
   - the CLI is served by `app/cli/mpdash.mjs/route.ts` with the name and addresses of the
     installation; upstream has a built file in `public/cli/`;
   - `lib/env.ts` has no default addresses.

   Not taken over: plans, design mockups, brand sources and screenshots in the upstream `docs/`. They
   hold the names and figures of the client.

5. **Clean by hand.** Read the whole diff once. Rules do not catch everything:
   - comments and test names that tell a story of the client: people, dates of incidents, review
     findings, message numbers;
   - real figures, article numbers, account ids, report numbers. Fixtures are synthetic only;
   - links to files this repository does not have.

6. **Check the migrations.**
   - A published migration is never edited or renumbered: `ops.schema_migration` of every
     installation holds its name and checksum. Only a new migration on top.
   - `create … if not exists` keeps an object of the same name that a migration of this repository
     created with another definition. Such an object has to be dropped first, see
     `0029_perf_indexes.sql`.
   - A migration that looks for its own name in `ops.schema_migration` must use the name here, see
     `0027_ozon_funnel_relabel.sql`.
   - A migration that changes rows must look for its own name like that: `worker migrate --reapply`
     runs it again over the data of the new worker. `apps/worker/test/upgrade-data.test.ts`.
   - Add the rows to `docs/MIGRATIONS.md`.
   - `apps/worker/test/upgrade-path.test.ts` compares a fresh install with an upgraded one. After a
     release of this repository add its migrations to the `PUBLISHED` list there.

7. **Run the checks**: `node apps/api/src/gen-openapi.ts` after a change of `packages/queries`, then
   `scripts/check.sh` and `node scripts/brand.ts check`.

8. **Look for leaks** in the whole diff and in the commit messages, with the private names in place
   of `NAME`:

   ```
   git diff BASE..HEAD | grep -E '^\+' | grep -niE 'NAME|DOMAIN|PERSON'
   git diff BASE..HEAD | grep -E '^\+' | grep -oE '[0-9]{6,}' | sort | uniq -c
   git log --format=%B BASE..HEAD | grep -niE 'NAME|DOMAIN|PERSON|[0-9]{6,}'
   ```

   The first and the third print nothing. Every number of the second has to be invented.
