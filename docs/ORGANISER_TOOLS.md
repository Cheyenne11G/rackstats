# Fixture generator and imports (Organiser Hub)

Owners and organisers of a league open these from **Organiser Hub → a league card → Fixture generator / Import & documents**, or from the sidebar while that league is active. Players never see them. Every write is a database function that checks the caller's role in that league (migrations 0017, 0019 and 0018, applied in that order).

## Fixture generator
Steps: format → participants and seeding → options → schedule → preview (adjust dates and tables) → save draft or publish.

| Format | How it works |
|---|---|
| Round-robin | Circle method. Every pair once (single) or twice with home/away swapped (double). Odd counts: one participant sits out per round (shown as byes). No pairing appears more often than the number of legs (checked again by the database). |
| Knockout | Bracket of the next power of two; seeds 1 and 2 can only meet in the final; byes go to the top seeds. Optional third-place playoff between the semi-final losers. |
| Groups → knockout | Snake distribution by seed (group sizes differ by at most one), round-robin in each group, the top N of each group fill a bracket (all group winners, then runners-up, so players from one group are kept apart early). |

**Drafts** create no fixtures and can be edited, regenerated or deleted. **Publishing** creates ordinary fixtures (1v1 challenges or team matches) once; a published competition is never regenerated or overwritten.

**Results and progression.** Results use the existing submit → confirm/dispute → organiser approve workflow, unchanged. A knockout winner goes through only when the fixture becomes *Finished*, which only an approval can do. Pending, confirmed, disputed and rejected results move nobody. If an approved result is reversed, or corrected to a different winner, the next-round slot is cleared and its unplayed fixture removed; if the next round already has a result, the reversal is refused until that later result is reversed. A drawn knockout match (possible in team matches) waits for an organiser to choose who goes through, with a reason. A competition fixture's players cannot be changed by hand (date, venue and table can).

**Group tables and tie-breaks.** Places come from approved results only: wins first, then the rules the organiser chose and confirmed (frame difference, frames won, head-to-head, in any order). The existing League table orders by points, then frame difference, so frame difference is the default. Ties the rules cannot separate are never decided at random: the organiser orders them and writes a note, which is kept in the competition history. The database checks the confirmed tables against the official results (more wins can never be placed lower, and frame difference / frames won are enforced when chosen).

## Imports
**CSV** (up to 1 MB, 2,000 rows): choose the type, download the template if needed, upload, match columns, review every row (fix or skip), confirm. **PDF** (up to 10 MB, 50 pages): the text is read in the browser, the type is detected (and can be changed), fixture lines and name lists go through the same review; lines that cannot be read reliably are listed separately and never imported. Rules PDFs are stored for reference (a common "race to N" can be suggested in the generator).

| Type | Result |
|---|---|
| Players, teams | New unlinked players/teams. Names already in the league are skipped, never overwritten. |
| 1v1 / team fixtures | A **draft** competition ("imported schedule") to review and publish. Rows already scheduled on that day are skipped. |
| Historical results | **Unverified** records only. They change no fixture, result or standing. |

Every import is applied in one transaction and recorded in the import history (append-only). Sending the same rows again returns the first summary and imports nothing. The original file is kept in the league's private documents.

## Security
- Private bucket `league-documents`, separate from profile pictures; the database reserves each file name and the storage policies only accept an upload to the uploader's own reservation; size and type are re-checked on commit. Only the league's owner and organisers can list, open (60-second signed links) or remove documents. Other leagues and players cannot.
- Files are checked by their bytes (PDF header and end marker, UTF-8 text without binary content), not by name. pdf.js runs with eval, scripting, XFA and font loading off, with page, text and time limits. File text is treated as data and shown as plain text.
- The competition and import histories are append-only. The competition audit log cannot be changed or truncated by anyone, and the server key can only read it (0019).
- Names starting with `= + - @` are refused on import, and every CSV the app writes (templates, summaries) escapes such cells, so a spreadsheet cannot run them.

## Limits and known gaps
- Group tables use wins as points (1 per win); draws count as played with no win.
- Head-to-head is applied as a mini-league among the tied players; the database records head-to-head decisions with the organiser's note rather than recomputing them.
- No Swiss or double-elimination formats.
- A published competition cannot be cancelled as a whole; unplayed fixtures can be deleted one by one (and recreated from the competition page).
- Scanned PDFs (images without text) cannot be read.
