# Editor import: legal brief (FL-1549)

Status: **draft for the owner and a lawyer to sign off.** This is not legal advice. It sets out the position we build to, the rules the code and copy follow, and the exact wording to use. Sign-off is tracked in the follow-up issue linked from FL-1549.

Scope: Studio's "Import a project" (epic FL-1540). It reads a project file another video editor saved, matches the media in the person's library and rebuilds the timeline. It also writes Final Cut Pro XML and FCPXML back out (FL-1566).

## Summary

| Question                                                            | Position                                                                    | Risk                               |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------- |
| Reading open interchange formats (FCPXML, FCP7 XML, OTIO, AAF, EDL) | Go ahead. They are published so other tools can read and write them.        | Low                                |
| Reading native project files (.prproj, .drp/.drt)                   | Go ahead, under the conditions below.                                       | Low                                |
| Reading iMovie projects                                             | Go ahead for the project data; never copy Apple's bundled sounds or themes. | Low (data), high (bundled content) |
| Reading CapCut drafts                                               | Do not build. Recent CapCut versions encrypt their draft files.             | High                               |
| Naming the editors in the interface and help                        | Go ahead as plain-text compatibility statements with a trademark notice.    | Low                                |
| Logos, app icons, "certified", "official", "partner"                | Never.                                                                      | High                               |

## 1. Reading other editors' project files

### Why this is allowed

- **A file format is not protected by copyright as such.** US courts treat the layout of data and the interfaces needed for compatibility as unprotected or fair use: _Lotus v. Borland_ (1st Cir. 1995), _Sega v. Accolade_ (9th Cir. 1992), _Sony v. Connectix_ (9th Cir. 2000), _Google v. Oracle_ (US 2021). In the EU, _SAS Institute v. World Programming_ (CJEU C-406/10, 2012) held that the functionality of a program, its programming language and its data file formats are not protected by copyright as such.
- **Canada (where Frameleaf is based)** allows reproducing a program for interoperability (Copyright Act s. 30.61) and has an interoperability exception to the anti-circumvention rule (s. 41.12). The US (DMCA s. 1201(f)) and the EU (Software Directive 2009/24/EC art. 6) have matching rules. We should not need any of these, because we circumvent nothing (see the conditions), but they back the same policy.
- **We read the person's own file.** The project file is data the person made with their own licensed copy of the editor. Frameleaf copies no vendor code, links no vendor SDK and ships no vendor file.

### The formats

| Format                                        | Who publishes it                                            | Our reader                                              | Notes                                                                                              |
| --------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| FCPXML (.fcpxml, .fcpxmld)                    | Apple, public developer documentation                       | `server/src/utils/studio-interchange/readers/fcpxml.ts` | Published for third-party exchange. We write `<!DOCTYPE fcpxml>` only; Apple's DTD is not shipped. |
| Final Cut Pro 7 XML (xmeml)                   | Apple, public documentation; Premiere and Resolve export it | `readers/fcp7.ts`                                       | Same as FCPXML.                                                                                    |
| OpenTimelineIO (.otio, .otioz, .otiod)        | Academy Software Foundation, Apache-2.0                     | `readers/otio.ts`                                       | Open standard. Our reader is our own code; no OTIO library is bundled.                             |
| AAF                                           | AMWA, open specification                                    | `readers/aaf.ts`, `readers/cfb.ts`                      | Our own reader; the AAF SDK is not used or shipped.                                                |
| CMX 3600 EDL                                  | Industry convention, decades old                            | `readers/edl.ts`                                        | Plain text.                                                                                        |
| Premiere Pro (.prproj)                        | Not published (gzip-compressed XML)                         | `readers/prproj.ts`                                     | Native format, read from the person's own file.                                                    |
| DaVinci Resolve (.drp, .drt)                  | Not published (archive of project data)                     | `readers/resolve.ts`                                    | Native format, read from the person's own file.                                                    |
| iMovie (.imovielibrary, iOS project archives) | Not published                                               | Not built yet                                           | See section 3.                                                                                     |
| CapCut drafts                                 | Not published; encrypted in recent versions                 | Not built; recommend never                              | See below.                                                                                         |

### Conditions the code and the team follow

1. **No vendor code or files.** Never copy, decompile, link or ship code, libraries, DTDs, templates, sample projects, presets or media from Adobe, Apple, Blackmagic Design, Avid or ByteDance.
2. **No circumvention.** Never decrypt, bypass or remove encryption, signatures, licence checks or any other access control in a project file. If a file is encrypted or protected, the import stops and says the file can't be read, and suggests exporting FCPXML, FCP7 XML, OTIO, AAF or EDL from the editor instead.
3. **Learn formats from files, not from the apps.** People who make test fixtures (FL-1548) use each editor normally under their own licence, save projects with media we own or that is CC0, and study the saved files. Nobody disassembles, decompiles or debugs the editors themselves. Several vendor licence agreements forbid reverse engineering the software; studying output files is not that, and keeping to output files keeps us clear of it.
4. **Fixtures are ours.** Fixtures in our test assets are made by us, with our own or CC0 media. Never commit a project file or media downloaded from a vendor or a third party.
5. **Best effort, no promises of fidelity.** Native formats change between versions. The import report already lists what came over, what changed and what didn't. Copy never promises a perfect or "lossless" import.

### CapCut

Recent CapCut desktop versions encrypt the draft file that holds the timeline. Reading it would mean breaking that encryption, which is the circumvention that condition 2 rules out, and CapCut's terms also prohibit it. Recommendation: no CapCut reader. If people ask, the help page says CapCut projects can't be imported, and suggests bringing in the exported video. Revisit only if CapCut publishes an export format (for example XML or OTIO) or an unencrypted project format.

## 2. Naming the editors

### Position

Saying which products we read is a compatibility statement. There is no other practical way to say "this opens a Premiere Pro project". That is nominative fair use in the US (_New Kids on the Block v. News America_, 9th Cir. 1992; _Toyota v. Tabari_, 9th Cir. 2010), referential use allowed by EU Trade Mark Regulation 2017/1001 art. 14(1)(c), and in Canada a descriptive use that isn't use "as a trademark" for our own goods (Trademarks Act ss. 4, 19, 20), provided it does not depreciate goodwill (s. 22) or suggest a connection (s. 7). The lawyer should confirm the Canadian point; Canada has no single named nominative fair use rule.

Other products do the same in plain text: DaVinci Resolve's import menu lists Final Cut Pro XML and AAF; Premiere Pro imports "Final Cut Pro XML"; LumaFusion and Descript offer export "to Final Cut Pro" and "to Premiere Pro"; dedicated conversion tools name both ends of the conversion in their product pages and add a trademark line.

### Rules

1. **Plain text only.** No logos, app icons, product artwork, colours or type styles that imitate a vendor's. The dialog's generic film icon (`mdiMovieOpenOutline`) is fine.
2. **Only to describe compatibility.** Names appear where we say what can be opened, what a project came from ("From Premiere Pro") or what we export. Not in our product name, feature names, URLs, ads keywords, domains or app store titles.
3. **No implied relationship.** Never "official", "certified", "approved", "partner", "integration with" or "powered by". "Opens", "imports", "reads", "from" and "exports to" are fine.
4. **Correct names, unchanged.** Adobe Premiere Pro, DaVinci Resolve, Final Cut Pro, iMovie, Avid Media Composer. Don't abbreviate in copy ("PPro", "FCP", "Resolve" on its own is fine only after the full name in the same view), don't pluralise or make them possessive, and don't translate them.
5. **Use the full name where people choose.** In the list of what can be opened, write "Adobe Premiere Pro" (Adobe's guidelines ask for the company name on first prominent use). The short label in the project's source line ("From Premiere Pro") may follow it.
6. **Trademark notice** wherever a list of the names appears: the import dialog, the help page, and the legal index.
7. **Comparison or marketing pages** (for example "Frameleaf vs Premiere") need their own review before they go out. This brief covers interface and help copy only.

### Exact wording

Import dialog, "What you can bring" list (labels; the descriptions stay as they are):

- `Adobe Premiere Pro`
- `DaVinci Resolve`
- `Final Cut Pro`
- `iMovie` (when the iMovie reader ships)
- `Other editors`

New line under the list, new i18n key `frameleaf_studio_editor_import_trademarks`:

> Product names are trademarks of their owners. Frameleaf isn't affiliated with or endorsed by them.

Project source line (no change): `From {app}`, with `app` one of `Premiere Pro`, `DaVinci Resolve`, `Final Cut Pro`, `iMovie`, or `Imported` for the open formats.

Unreadable or encrypted file (new message, used for CapCut and any protected file):

> This project file is protected, so Frameleaf can't read it. In your editor, export the timeline as Final Cut Pro XML, OpenTimelineIO, AAF or EDL, and import that instead.

Help page (frameleaf.app docs, editor import), at the end:

> Adobe and Premiere Pro are either registered trademarks or trademarks of Adobe in the United States and/or other countries. DaVinci Resolve is a trademark of Blackmagic Design Pty. Ltd. Final Cut Pro and iMovie are trademarks of Apple Inc., registered in the U.S. and other countries and regions. Avid and Media Composer are trademarks or registered trademarks of Avid Technology, Inc. All other product names are trademarks of their respective owners. Frameleaf is not affiliated with, sponsored by or endorsed by Adobe, Apple, Blackmagic Design or Avid.

Legal index (frameleaf.app/legal), under a "Trademarks" heading: the same paragraph.

## 3. iMovie's bundled content

iMovie ships soundtracks, sound effects, theme graphics and trailer templates inside its app. Apple's licence lets the person use them in projects they make with iMovie. It does not let a third party pull those files out of the app and store copies elsewhere. If Frameleaf copied them into the library, our software would be making and keeping copies of Apple's audio and graphics that the person never supplied.

Rule: **never copy Apple's bundled iMovie content.** A clip that uses it comes over as a placeholder named after the item ("iMovie sound: Upbeat"). The import report says so and suggests adding the person's own music or choosing another track; the existing relink dialog puts a file in its place. Media the person exported or added themselves (including media carried inside an iMovie project archive that the person exported) is their own and imports like any other carried media.

Report wording for these clips:

> {count} sounds came from iMovie's own library, which Frameleaf can't copy. They're placeholders now: add your own music or choose another track.

## What we need signed off

1. Section 1, including the CapCut recommendation and the Canadian interoperability position.
2. Section 2: the rules and the exact notice and dialog wording, including the Canadian trademark position.
3. Section 3: placeholders for iMovie's bundled content.

Until sign-off, building continues; the interface keeps the product names, as the epic says. If naming is refused, the dialog falls back to file types only (".prproj", ".drp", ".fcpxml"). If the readers for native files are refused, the dialog keeps only the open formats and asks people to export one.
