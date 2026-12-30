# Creators in Boards

Boards has two areas: **Items**, your collections, and **Creators**, where Library saves media from the web. Follow a channel or account and Library keeps its own copy of what they post. Downloads run on Library and continue after you close the browser. **Downloads**, in the Creators list, shows your latest 100 downloads: what is running, what is waiting its turn, what needs you and what was saved, with the reason a download stopped. A download you started yourself can be tried again there; for a creator you follow, use **Check now** on their page.

## Add from the web

Open **Creators** and paste an address into the box. Library reads the address and chooses for you:

- **A whole channel, account, profile or page is followed.** Choose what to save, the video quality, how far back to go and how often to look for new posts. How far back is always asked; nothing is chosen for you. You can change all of it later on the creator's page.
- **One video or post is downloaded.** It comes with its title, description, tags and posting date. Its creator is added under Creators so the item has a home, but you are not following them unless you turn on **Follow them too**.
- **Any other page** lists the media Library found on it, for you to choose from.

Ordinary downloads keep the best available original format unless you pick a lower quality. Segmented HLS/DASH streams, MPEG-TS and separate tracks are assembled into an MP4, keeping the original codecs where MP4 supports them. Active livestreams and DRM-protected playback are unsupported.

## A creator's page

Each creator has a page laid out for their platform: YouTube has Videos, Shorts, Live and Playlists; X has Posts, Media and Videos; Pinterest has Boards and All pins; Facebook has Posts, Photos, Videos and Reels. Other sites get a general layout.

Filter by videos or pictures and by **Not watched yet**, sort, and search within the creator. Open an item to see its details: the title, description, tags and posting date from the post, who posted it, and whether it came from your subscription or a single download. Library remembers what you have watched and where you stopped.

For a creator you follow, **Check now**, **Pause** and **Subscription** are on the page. Unfollowing keeps everything already saved. Removing or deleting an item means it is not downloaded again.

Creators can be put in folders. A folder is a private Boards collection. A creator's collection starts private; sharing it later never shares your connection to the site.

Checks run hourly by default; you can choose 15 minutes, hourly, every six hours or daily. A login error, rate limit, truncated list or uncertain empty response does not mean that all history was saved.

## Connected sites

Connect only the site you want Library to access. Save to Frameleaf requests cookie access and the selected host permissions when you choose to connect. Library retains that site's access for scheduled downloads; sharing a collection never shares the connection. Some providers need supported credentials or tokens instead of browser cookies, such as a Bluesky app password or Reddit OAuth credentials.

Refresh access when a session expires. A post the site will not show your account (a private account you do not follow, a blocked account, or age-restricted media your account has not turned on) fails on its own with that reason; it does not disconnect the site or stop your other downloads. Disconnect removes the retained credentials and stops dependent work. Signing out of the browser extension leaves already accepted Library downloads and subscriptions running. Account disablement, subscription pause and destination permission changes are still enforced.

Site access is transferred over HTTPS. At home, the simplest way is your server's [free secure address](/guides/remote-access#secure-address-on-your-home-network-free): if the extension is signed in without HTTPS, open its Settings and choose **Use the secure address**. A Library address using a generated self-signed certificate can be used after Chrome trusts that certificate. Choose **Open Library**, accept the certificate in the browser, then choose **Retry** in the extension. If the browser exception does not apply to extension requests, import and trust the certificate for that Library address using Chrome's certificate manager or your operating system's trust settings, then retry. Saving a preference does not disable certificate verification.

Partitioned cookies are not converted into unrestricted cookies. If a connection depends on them, use a supported provider authorization method. The extension does not copy your browser profile or put site credentials in its persistent capture queue.

## Show Boards albums in Photos

Boards keeps what it saves out of Photos. To see it there too, turn on **Show Boards albums in Photos** under **Your preferences › Look & playback**.

- Every Boards album appears in the Photos album list, and the photos and videos in those albums appear in the timeline, search and memories. An archived item stays out of the timeline, as it does for any photo. New downloads and new Boards albums join them while the setting is on.
- Boards keeps its own layout. Each file is still stored once, whichever side you open it from.
- Fonts, audio and other files that are not photos or videos stay in Boards, and so does anything that is not in an album. An item in no album can still be shown with **Show in Photos too**, where the item offers it; fonts do not.
- You can merge a Boards album into a Photos album, or move it into a Photos collection. Creators and subscriptions keep downloading into the album that remains.
- Archiving an item in Photos leaves it in Boards. Moving it to the trash from Photos only takes it out of Photos; move it to the trash from Boards to remove it.
- Turning the setting off stops sharing new downloads. What is already in Photos stays there; choose **Where it shows › Boards only** to take items back out.

## Show one collection or creator in the Library

You can also show a single collection, a single creator or every creator in the Library, instead of all of Boards. In Frameleaf 2.0, right-click a collection or a creator in the sidebar of Boards (or use the **…** on a collection) and choose **Show in Library**. Each creator's page has the same switch, and **Creators** has one for every creator. The message that follows has an **Undo**, which puts back exactly what was there, also what you had taken out or put in by hand. The page says so while a large collection is still on its way. The API has it too: `GET` and `PUT /boards/library`.

- The photos and videos of that collection or creator appear in the timeline, search and memories, and on your phone. New ones follow within about a minute, also those in collections inside it. The collection itself stays in Boards.
- A choice for one collection inside, or for one creator, goes before the choice for the whole.
- Taking it back puts things as they were. A photo that was in the Library by itself stays, and so does one that another shown collection or creator holds. Nothing is deleted or moved to the trash.
- If you take one item out of the Library yourself, it stays out until you choose again for its collection or creator. If you put one in yourself, it stays in for good, also after you take the choice back.
- An item you remove from a shown collection, or whose shown collection you delete, leaves the Library too, unless something else still shows it. It stays in Boards. The message that follows a removal has an **Undo**.
- Merging a shown collection into one that is not shown does the same: its items leave the Library, because the collection they are in now is not shown. Show the merged collection to bring them back.
- After you remove a creator, or a saved item is linked to a creator later, the Library follows within the hour.
- To the rest of Frameleaf these are changes to your Library like any you make by hand. A partner you share only chosen albums, people, folders or dates with receives the items that match, and automations that run when a photo changes run for them too. Copies a partner already received stay with them after you take the choice back.
- Turning on **Show Boards albums in Photos** covers everything in your Boards albums. What it brings into Photos stays there, also after you take back the choice for one collection or creator.
- Large collections are changed in the background. Only work an item still needs, such as finding faces or checking for sensitive content, is queued, and it waits for quiet hours and paused queues like any other.

## Coverage

Individual media uses the installed yt-dlp extractors, including generic extraction, and gallery-dl for image and gallery coverage. Creator-feed support is checked separately for the supplied URL. There is no fixed list restricting individual URLs to these providers.

The bundled versions for capability format 1 are yt-dlp **2026.10.26**, gallery-dl **1.32.19**, yt-dlp-ejs **0.8.0**, and curl-cffi **0.17.0**. The Library API reports the installed engine versions and whether its isolated runtime is available.

| Provider                   | Single items                        | Following a creator                            | Tried on the real site |
| -------------------------- | ----------------------------------- | ---------------------------------------------- | ---------------------- |
| YouTube                    | yt-dlp                              | Videos, Shorts and archived streams            | Not yet                |
| X                          | gallery-dl, yt-dlp where applicable | Authored posts and replies                     | Not yet                |
| Facebook                   | yt-dlp, gallery-dl                  | Where the extractor offers a feed              | Not yet                |
| Pinterest                  | gallery-dl                          | Profiles and boards                            | Not yet                |
| Reddit                     | gallery-dl, yt-dlp where applicable | Creator submissions                            | Not yet                |
| Bluesky                    | gallery-dl                          | Authored posts and replies                     | Not yet                |
| Other supported extractors | Per-URL inspection                  | Offered when an identifiable feed is available | Provider dependent     |

Extractor catalogue presence is not a successful live account test. Sites change, accounts have different access, and providers can cap history. Consult the upstream [yt-dlp supported-site guidance](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md) and [gallery-dl capabilities](https://gdl-org.github.io/docs/supportedsites.html); Library's actual inspection and error state determine what can be saved now.

## Operating Library

The image supplies the pinned Python runtime, Node EJS support and FFmpeg. Extraction requires Linux seccomp enforcement and uses a per-job Unix-socket broker that permits checked public network addresses. Redirects, manifests, media fragments and keys use the same boundary. Unsupported enforcement makes extraction unavailable; it never enables direct-network fallback. This network boundary is not a complete filesystem sandbox.

Keep the Library database and its private `.frameleaf-media/session.key` together when backing up or restoring connections. The key directory must belong to the Library process user with mode `0700`, and the key must have mode `0600`. Keep this key outside media exports. Custom-UID installations must retain matching ownership. When Library runs as root (the default image), each extraction runs as its own unprivileged user and cannot read the key. In a rootless or custom-UID installation Library cannot switch users, so extraction runs as the Library user and the key's file permissions do not keep it out; the network boundary and the write-only connection API still apply. This is an accepted limit of those installations. Losing the key requires reconnecting sites; changing the key does not decrypt existing connections.

Library allows two concurrent downloads and serializes work for each provider/session. Its existing queue admission and storage limits also apply. Rate limits use bounded retry/backoff; authentication, unavailable destinations and quota problems require attention.

Metrics include queue age, retained download bytes, failures by extractor, expired connections, retries and subscription lag. They exclude cookies and source URLs. When reporting an error, include the Library version, extractor versions and the displayed error; do not attach cookies, signed media URLs or credential files.

Extractor updates ship in reviewed Library builds. Update both requirement pins and hashes, retain third-party notices, run the generated media/network fixtures on both image architectures, and repeat public and authorized-account qualification. Record limited histories and unsupported authentication separately from individual-post results.
