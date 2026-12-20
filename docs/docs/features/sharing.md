# Sharing Photos, Videos, and Albums

Frameleaf lets you share media privately with other accounts on your server or externally with anyone via customizable public links.

## Sharing with accounts on your server

### Shared albums

Invite other users on the same Frameleaf server to collaborate on an album as **Editors** (view and contribute their own photos and videos) or **Viewers** (read-only access).

#### On the web

1. Open the target album and select **Share** in the album header.
2. Under **Invite someone**, search by name or email and select the account.
3. Assign **Editor** or **Viewer** permissions.
4. Select **Done**. Reopen the same dialog anytime to adjust roles or remove members.

#### On mobile

Open the album, tap its menu, choose the option to add members, and select the users you want to invite.

### Partner sharing

To mirror your entire library automatically to another account on the server, see [Partner sharing](/features/partner-sharing).

### How Locked items behave when shared

Locked assets—and any items matched by your Locked rules (people, pets, and tags configured in security settings)—are shared exclusively via partner sharing, where they arrive locked. Shared album members, space members, item-by-item shares, and public links never display them even if they reside in a shared album. See [Locked](/features/locked#locked-rules-and-what-you-shared).

## Public share links

Create a public link to share an album or an ad-hoc selection of photos and videos with recipients who do not have a Frameleaf account. Links use a high-entropy random token by default so URLs cannot be guessed:

```text
https://photos.example.com/share/JUckRMxlgpo7F9BpyqGk_cZEwDzaU_U5LU5_oNZp1ETIBa9dpQ0b5ghNm_22QVJfn3k
```

### Creating a link

- **From selected items** — select photos or videos in the timeline and click **Share link** in the selection bar.
- **From an album** — open the album and click **Links** in the album header.

### Link permissions and options

In the **Create shared link** dialog you can tailor access:

- **Description** — optional heading shown to visitors opening the link.
- **Custom address** — a human-friendly slug in place of the random token.
- **Password** — require a passphrase before media is revealed.
- **Expiration date** — automatically deactivate the link after a chosen time.
- **Allow download**, **Allow upload**, and **Show metadata** — control whether visitors can download originals, contribute their own uploads into your account, or inspect EXIF metadata.

Confirm with **Create link**; modify any setting later through **Edit shared link**.
