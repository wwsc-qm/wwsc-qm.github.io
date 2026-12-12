# WWSC QM app, version 0.9: setup guide

One app for the whole QM job. It opens on a **Home** page: your counters, quick buttons, things that need attention, and today's lorries with a call button for each driver.

| Section | What it does | Who |
|---|---|---|
| **Check-in** | The bag drop. A departures board, inspecting each box, tagging it, and checking it in to the packing list | Admin, Quartermaster |
| **Scan** | Opens with *What are you scanning for?*: **Look up an item**, **Load / unload a lorry**, and for the QM team also **Bag drop check-in**, **Lend out** and **Return**. Scanner helpers see Look up and Load / unload only | Admin, Quartermaster, Scanner |
| **Trips** | Lorries, drivers and their phone numbers (tap to call), dates and routes | Admin, Logistics |
| **Report** | One page: % of tagged items scanned onto a lorry, the items **not loaded yet**, and the whole **packing list next to the lorry** (lorry, loaded at, time, by), like a spreadsheet, with filters and an **Excel download**. Trip details (by stop, flagged scans) folded underneath. Switch between To camp and Back home | Everyone |
| **Tags** | Create tag codes; print QR stickers and back stickers on the QL-800; the tag register | Admin, Quartermaster |
| **Settings** | The camp name; departments (name, check-in code, sticker prefix); camp sites (add, rename, colour, remove) and their drop-off zones; the team; and places (lorry stops) | Admin |
| **Assets** | The asset register: what WWSC owns, where it is and its condition. Import your stock list, tag items as you go, print asset stickers, move items. Only Admin can delete an item | Admin, Quartermaster |
| **Lend & Return** | Lend assets to a person or another camp, return them, the overdue list and the lending report | Admin, Quartermaster |
| **Online check-in** | Departments list their boxes before bringing them to QM: one by one, or **upload a list** (paste from a spreadsheet, or a .csv/.xlsx file) | Each department, with its code |

**How it's built**

The app is a web page on GitHub Pages: free, works on phones, can use the camera, and opens without signal. Everything is saved in your **Google Sheet**, through Apps Script.

The app has to live outside Google because, since early 2026, Google has stopped Apps Script pages from opening the phone camera.

| Folder | Goes to |
|---|---|
| `server/` | The Apps Script of the Google Sheet |
| `app/` | The GitHub repository that GitHub Pages serves |
| `tools/` | Only for rebuilding the demo (see the end of this guide) |

## Deploy checklist (about 1 hour, then one test evening)

Tick these off in order. Each step points to the part of this guide with the details.

- [ ] **0. Accounts:** QM Google account and GitHub account, both with 2-step verification on. *(Before you start)*
- [ ] **1. Sheet code:** paste the 7 files from `server/` into Apps Script, then **Save**. *(1.1)*
- [ ] **2. Tabs:** reload the Sheet, run **WWSC Tags > Set up tabs**, then **Add or reset a team member** for yourself as Admin. *(1.2)*
- [ ] **3. Web app:** **Deploy > New deployment > Web app**, Execute as **Me**, access **Anyone**. Copy the `/exec` URL. *(1.3)*
- [ ] **4. GitHub:** new **public** repo `wwsc-qm`, upload every file in `app/` except `demo-server.js`, paste the `/exec` URL into `config.js`, turn on Pages. *(Part 2)*
- [ ] **5. Check it's live:** open `https://<github-name>.github.io/wwsc-qm/`. The yellow *Demo mode* box must be **gone**, and you can sign in with your name and PIN. If the box is still there, `config.js` doesn't have the right URL.
- [ ] **6. Settings in the app:** camp name, departments (codes and prefixes), camp sites and zones, places, team. *(Part 3)*
- [ ] **7. Printer:** QL-800 on the Mac, Editor Lite light off, test stickers. *(Part 2, Part 4 step 1)*
- [ ] **8. Test evening:** Part 4 with two or three phones.
- [ ] **9. Security:** go through *Security: what to know before going live*.
- [ ] **10. Assets** (when you're ready): import **WWSC assets import.xlsx**. *(Assets)*

**If something goes wrong after a step:** the app shows the error message from the server. Most first-time problems are:
- **"The Assets tab is missing"** or a missing column: run **WWSC Tags > Set up tabs** again.
- **Demo mode won't go away:** the URL in `config.js` must start `https://script.google.com/macros/s/` and end `/exec`.
- **Changes to the .gs files don't show:** you need **Deploy > Manage deployments > (pencil) > Version: New version > Deploy** after every change.
- **Phones still show the old app:** close the app fully and open it twice.

## Before you start (10 minutes)

- [ ] A **shared QM Google account** that will own the Sheet, with **2-step verification** on.
- [ ] A **GitHub account** on the QM email, with **2-step verification** on (Settings > Password and authentication).
- [ ] A Mac or laptop with **Chrome** and the **Brother QL-800 driver** installed.
- [ ] The unzipped `wwsc-app` folder.

Follow Parts 1 to 4 in order. Part 1 and 2 take about 30 minutes together.

---

## Part 1: The Google Sheet (about 15 minutes)

### 1.1 Paste in the code

1. Sign in to the shared QM Google account and open the **WWSC QM Data** Sheet. If you don't have one yet, create a blank Sheet.
2. Click **Extensions > Apps Script**.
3. Make one Apps Script file for each file in `server/`, and paste in its contents:

   | Apps Script file | Type | Paste from |
   |---|---|---|
   | `Code` | Script | Code.gs |
   | `Api` | Script (**+ > Script**) | Api.gs |
   | `Scan` | Script | Scan.gs |
   | `Pack` | Script | Pack.gs |
   | `Assets` | Script | Assets.gs |
   | `Rules` | Script | Rules.gs |
   | `Index` | HTML (**+ > HTML**) | Index.html, the old Tag Creator, kept only as a backup |

4. Click **Save**.

### 1.2 Create the tabs and the first Admin

1. Reload the Sheet. Click **WWSC Tags > Set up tabs**, and allow access when Google asks.
   - Google warns that the app isn't verified. Click **Advanced > Go to project > Allow**.
   - The tabs created are: Tags, Sites, Departments, Team, Locations, Trips, Scans, Packing, Config, Assets, Asset_Log and Asset_Loans. Running it again is safe: it only adds what's missing.
2. Click **WWSC Tags > Add or reset a team member**. Enter your own name, the role **Admin**, and a PIN.
3. In the **Config** tab, check that **Camp** shows this year's name, for example *WWSC 2026*.

### 1.3 Deploy as a web app

1. In Apps Script, click **Deploy > New deployment > (gear) Web app**.
2. Set **Execute as: Me** and **Who has access: Anyone**.
   - It must be **Anyone**, because the app calls it without a Google sign-in. Names with PINs, and department codes, are what protect it.
3. Click **Deploy** and copy the **Web app URL**. It ends in `/exec`.

**After any code change:** go to **Deploy > Manage deployments > (pencil) > Version: New version > Deploy**. The URL stays the same.

---

## Part 2: The app on GitHub Pages (about 15 minutes, once)

1. Create a free account at github.com. Use the QM email, so the next quartermaster can take it over.
2. Create a new repository called `wwsc-qm` and make it **Public**.
   - Free Pages needs it to be public.
   - The code holds no data and no passwords.
3. Click **uploading an existing file** and drag in **every file in `app/` except `demo-server.js`**. Commit.
   - `demo-server.js` is only for the demo. It holds sample data, including your stock list, so keep it out of the public repo. The real app doesn't need it.
4. Open `config.js` in GitHub and click the pencil. Paste your web app URL in place of `PASTE_YOUR_APPS_SCRIPT_WEB_APP_URL_HERE`, keeping the quotes. Commit.
   - It must be the exact URL from step 1.3, starting `https://script.google.com/macros/s/` and ending `/exec`. Anything else and the app stays in demo mode.
5. Go to **Settings > Pages**. Under **Branch**, choose **main**, folder **/ (root)**, then **Save**.
6. After a minute the app is at `https://<github-name>.github.io/wwsc-qm/`.

**On each phone:**
1. Open the link in Chrome (Android) or Safari (iPhone).
2. Sign in, and allow the camera when asked.
3. Add it to the home screen:
   - Android: Chrome menu, then **Add to Home screen**.
   - iPhone: Share, then **Add to Home Screen**.

**On the Mac with the printer:**
1. Plug in the QL-800 by USB and switch it on. The **Editor Lite** light must be **off**: hold the Editor Lite button until it goes out. With it on, the Mac sees a USB drive instead of a printer.
2. Check that **QL-800** is listed under System Settings > Printers & Scanners.
3. Open the same link in Chrome and sign in. **Tags** is where you create and print stickers.
4. Pressing Print opens Chrome's print window: choose **QL-800**, the paper size (see Part 4), scale 100%, then Print.
5. *Optional, to skip the print window:* make the QL-800 the default printer, then open the app from a Chrome shortcut started with `--kiosk-printing`. Every print then goes straight to the QL-800. Phones can't print: the QL-800 is USB only.

**Keep in mind:**
- **Rules must match.** `app/rules.js` and `server/Rules.gs` must stay identical.
- **Demo mode.** With the placeholder still in `config.js`, the app runs in demo mode on sample data. It is handy for training, and nothing is saved.

---

## Part 3: First-time settings (Admin, in the app)

1. **Settings > Camp:**
   - Check the camp name.
   - Keep **Use the packing list** on. When it's on, a box must be checked in at QM before it can be loaded.
2. **Settings > Departments:**
   - Every department has a **check-in code** (6 digits) and an **asset sticker prefix** (ACT, QM…). Tap **Edit** to change the name, code or prefix. **+ Add a department** adds one.
   - Press **Edit > Random > Save** for each department before camp, so nobody uses the starting codes. Give each department head their code privately.
   - A new code signs out anyone using the old one.
3. **Settings > Camp sites:** Nomad (NMD, yellow) and Murni (MRN, white) are there already. **+ Add a camp site** gives a new site its letters (its tag prefix and lorry stop) and sticker colour. A site's letters can't change once tags or trips use them, and **Remove** then hides it instead of deleting it, so its history stays.
   **Settings > Drop-off zones:** set the zones for each camp site, up to 6. **Edit** renames a zone and carries the new name to the items going there.
4. **Settings > Team:** add everyone with a role and a PIN:
   - **Admin:** the HoD only. Everything, including Settings, the team and department codes.
   - **Quartermaster:** the QM team. Tags, check-in, Assets, scanning and "load anyway", but not Settings.
   - **Scanner:** helpers at the lorry. Scan loading and unloading, Look up, and undo their own scan within a few minutes. If a scan is refused, they put the item aside for a Quartermaster.
   - **Logistics:** trips (lorries, drivers, routes) and reports.
5. **Settings > Places:** Northwest (NW), Nomad (NMD) and Murni (MRN) are there already. Tap **+ Add a place** and add **Central (CEN)** and **No 2 (NO2)** as Storerooms.
   - Camp sites are added under **Camp sites** (step 3), not here: they appear in Places by themselves.
6. **Tags:** create and print a stack of yellow (NMD) and white (MRN) tags before check-in day.
7. **Assets** (see *Assets* below): check the prefixes in Settings > Departments, then import the stock list.
8. **Security:** go through the list under *Security: what to know before going live* near the end of this guide.

---

## Part 4: Test before camp (one evening)

1. **Printing.**
   - Tags > Create: create 2 Nomad Tag A tags, then **Print these now**.
   - In the print window, choose QL-800, paper **50 × 65 mm**, scale 100%.
   - The QR should measure **35 mm**.
   - Do the same for Tag B on the 29 mm roll: paper **29 × 45 mm**, QR **22 mm**.
   - Asset stickers: **Assets > + Add an item > Save and print sticker**, paper **29 × 62 mm**. Check the name is readable and the QR scans in **Scan > Look up**.
2. **Online check-in.** On a phone, choose your department, enter its code, and add two boxes.
3. **Bag drop.**
   - Open Check-in and tap the department.
   - Run **Start bag drop**, tick the inspection, scan a tag, and **Check in**.
   - Check that a row appears in the **Packing** tab.
4. **Trip.** In Trips, create one for Northwest › Nomad › Murni.
5. **Loading.**
   - Scan, choose **Load at Northwest**, and scan the checked-in tag. It should be **green**.
   - Then scan a tag that was **never checked in**. It should be **red**, with "Not checked in".
6. **Unloading.** Switch to **Unload at Nomad** and scan. It should be green.
7. **Report.** Check that it shows the boxes still on the lorry, and the boxes checked in but not loaded.
8. **Trip home.**
   - In Trips, create a **Back home** trip for Nomad › Northwest.
   - Load the same tag at Nomad, then unload it at Northwest. It should be green.
   - Try unloading a tag that goes back to another storeroom. It should say "Goes back to …".
   - In Tags > Tag register, open the tag and choose **Done**. It is free again.
9. **Assets.**
   - Import the asset file, then press **Tag and print** for 2 items, and stick the stickers on.
   - Scan one in **Assets > Scan**: the item opens. Move it to Nomad.
   - In **Scan > Look up**, scan the same sticker: it shows the item at Nomad.
10. **Excel.** In Report, press the Excel download and open the file.
11. **No signal.** Turn on flight mode and scan. The top should show "waiting". Turn signal back on, and it should show "All sent".
12. **Five phones at once.** Five people scan at the same time for a minute. Check the **Scans** tab for missing or doubled rows.

---

## Day-to-day SOP

*New in this version:*
- **Items, not just boxes:** each check-in is an **item**, with a **Type**: Box/Bag, Bundle (sticks, poles, wood), Loose item, or Equipment. A **Long (over 2 m)** tick marks long items. The inspection checklist at the counter matches the type.
- **Look up** in Scan shows what a box is and where it should go, without recording anything. The card shows the tag and its status at the top, a highlighted **Next step**, then labelled rows (Box, Route, People and time). Admin and Quartermaster also get **Edit tag** and, before loading, **Undo check-in**. **History** lists the tag's lorry scans, newest first. Admin and Quartermaster can **Undo** the newest one to step the box back (unloaded → on the lorry → checked in), then use Undo check-in if needed. Scans are always undone newest first, and nothing is deleted: an Undo row is added to the Scans sheet. The trip report has the same Undo on **Latest scans**. An asset sticker shows its location, quantity, who has it on loan, and buttons for Assets and Lend & Return.
- **Packing list, item details (Admin and Quartermaster):** every checked-in item (Checked in, On lorry, At camp, Returned) has **Details and edit**. It opens the item's Look up card in a pop-up, with History and Undo, Edit tag, and **Update details**: department, contents, type, pieces, size, zone, fragile, long, packed by and note. Destination and storerooms stay locked to the tag: to send an item elsewhere, undo its lorry scans, undo the check-in and re-tag it. Each save adds "Updated by NAME date time" to the note.
- **Items in a box:** a checked-in box (for example MRN-0001) has one **Items in this box** list. Each item is either an asset from the inventory or a typed item. Admin and Quartermaster type in the box: matching assets (by name or code) pop up to tap, or press **Add** to keep it as a typed item; **Scan** reads an asset sticker. Set how many on each row, or tap ✕ to remove. Tap an asset to open its page in Assets. An asset is in one box at a time: adding it to another box moves it. Looking up the asset shows **Packed in MRN-0001**. Typed items are saved in the Items column, one per line ("Wok x2"); assets in the **Assets** column, added automatically. Undo check-in empties the assets. Asset locations do not change on their own.
- **Tag register, finding a tag:** type just the number (45 finds NMD-0045 and MRN-0045), or tap a block of 100 (0001–0100, 0101–0200, …) to show only those tags, in number order. Tap the block again to show all.
- **Force check-in:** a box that fails an inspection check can still be checked in when QM writes what is wrong. It shows "Checked in with issue".
- **Optional photo** at check-in. Photos go to a Drive folder called *WWSC QM photos*, and a small copy stays in the Packing tab.
- **Counter at camp sites,** for boxes repacked for the trip home.
- **Tags handed back to QM:** in **Tags > Tag register**, open the tag to free it. Then either the box is finished, or it needs a new tag, or it is not going.
- **Tag given out without check-in** (a last-minute tag): in **Tags > Tag register**, open the tag and tap **Given out without check-in? Record what it's on**. Fill in the department, what it is and the zone, then **Record it**. The item goes on the packing list as checked in, marked *Not inspected: last-minute tag*, so it can be scanned onto the lorry and shows in the report.
- **Correcting an item later** (wrong department, contents or zone): open its tag in **Tags > Tag register** and tap **Update details**. Its status, inspection and tag stay as they are.

1. **Before camp:**
   - Departments list their boxes online: what's in each one, size, where it's going, and the zone.
   - **Size** follows the blue security tote boxes (outside size, length × width × height):

     | Size | Up to |
     |---|---|
     | **S** | 52 × 34 × 31 cm |
     | **M** | 59 × 39 × 36 cm |
     | **L** | 66 × 45 × 40 cm |
     | **XL** | Bigger than 66 × 45 × 40 cm |
   - QM prints enough tags.
2. **Check-in day: the departures board.** Departments bring their packed boxes to the QM counter.
3. **For each box, QM:**
   1. **Checks the list:** the contents, and whether anything needs fixing.
   2. **Inspects it:** contents match, sealed, department name on the box, no loose knives, gas or fuel, two people can lift it, and fragile is marked.
   3. **Tags it:** a yellow tag for Nomad, white for Murni. Scan it, or tap "next new tag".
   4. **Checks it in.** A box that fails inspection is **rejected**, with a reason the department sees.
4. **Logistics** sets up the trips. **Scanners** load at the storeroom and unload at camp.
   - Wrong lorry, wrong site, wrong storeroom, or not checked in: the app refuses or flags it.
5. **Going home:** a "Back home" trip. Each box comes off at its **Return to** storeroom, which is where it was checked in unless QM changed it.
6. **Reports** at any time. **Close** each trip when its lorry is empty.

**Everything is recorded.**
- **Packing:** every box, its inspection, and who checked it in.
- **Scans:** every scan, including refused and repeated ones, with who made it and when.
- Nothing is deleted. Undoing a scan, or removing a box, adds a row or changes a status instead.

**Next camp:** change the camp name in Settings, for example to WWSC 2027. The packing list starts empty, and the tags are reused.

## Good to know

- **Photos need Drive access:** the first time a photo is saved, Google asks the QM account for Drive access. Allow it.
- **The spreadsheet reader:** uploading .xlsx uses SheetJS 0.18.5. It reads the department's own file in their own browser. Pasting from the spreadsheet works just as well.

- **Lockouts:**
  - Five wrong PINs lock a name for 15 minutes. Each further five locks it twice as long (30 minutes, 1 hour … up to a day). A right PIN resets it. An Admin can unlock it sooner by setting a new PIN in Settings > Team.
  - Too many wrong PINs on real names across everyone (60 in 10 minutes) pauses sign-ins for the rest of that 10 minutes. Made-up names are not counted, so a stranger can't lock the team out.
  - Ten wrong codes for one department block it for 10 minutes; 30 in six hours block it until QM presses **New code** for that department.
- **Department codes are now 6 digits.** Older 4-digit codes still work until you press **New code**. Press it for each department before camp.

## Security: what to know before going live

The app is on GitHub Pages, so **the code is public. That is fine**: it holds no data, no passwords and no secret keys.

**Where things live:**

| Thing | Where | Who can see it |
|---|---|---|
| App code (app/) | Public GitHub repo | Anyone |
| The Apps Script link (config.js) | Public GitHub repo | Anyone, but it is useless without a name + PIN or a department code |
| Names, PINs (hashed), scans, packing list, driver phones | The Google Sheet | Only people you share the Sheet with |
| The signing key for sign-ins | Script Properties (inside Apps Script) | Only the Sheet's owner |
| Photos | The QM's Google Drive | Only the QM account, unless shared |

**What protects it:**
- Every action needs a sign-in, which runs out after a set time, and is checked against the role (Admin, Quartermaster, Scanner, Logistics, Department).
- PINs are stored hashed, not as numbers. Wrong guesses lock out (see above).
- A department can see and change only its own items and photos.
- Text that looks like a spreadsheet formula (starting with `=`, `+`, `-`, `@`) is stored as plain text.
- The page only runs its own scripts and only talks to Google Apps Script (a content security policy in index.html). No outside script links.

**What you need to do:**
1. **Turn on two-step sign-in (2FA)** for the GitHub account and the Google account that owns the Sheet. Whoever can change the GitHub code could change the app to steal sign-ins.
2. **Add only people you trust as collaborators** on the GitHub repo. Everyone else only needs the link.
3. **Share the Sheet with as few people as possible.** It has names and drivers' phone numbers. Don't make it "anyone with the link".
4. **Use 4-digit PINs that are not 1234, 0000 or birthdays,** and send department codes privately, not in the big group chat.
5. **After camp,** press **New code** for every department, and remove team members who are no longer helping.
6. **If a phone is lost:** in Settings > Team, set a new PIN for that person. Their old sign-in stops working.

**Known limits (fine for a volunteer camp):**
- A 4-digit PIN is a small lock. The lockouts make guessing slow, but this is not bank-level security. Don't store anything in the Sheet you would mind leaking.
- The Apps Script deployment must be set to "Anyone". Google can't check who is calling; the app's own sign-in does that.
- A private GitHub repo with Pages needs a paid GitHub plan. A public repo is fine because there are no secrets in it.
- SheetJS 0.18.5 has known problems with deliberately harmful spreadsheet files. It only ever opens the department's own file on their own phone, and pasting works if you prefer to avoid it.
- **Sticker paper and heat:** DK labels are heat-sensitive and darken in heat. Test one in a hot car. If it darkens, put clear tape over the stickers.
- **Backups:** use **File > Make a copy** of the Sheet before each camp.

## Assets

The asset register is separate from the lorry tags. Lorry tags (NMD-, MRN-) are reused every camp. **Asset stickers stay on the item for life.**

**Two kinds of asset**
- **Tracked:** one thing with its own sticker. Electronics, powered tools, and anything over about RM 100: walkie-talkies, flood lights, hailers, electric pumps, measuring wheels.
- **Counted:** a group of the same thing with one sticker on its bin or shelf, and a quantity: 7 mallets, 11 tube leashes, 9 hand fans.

**Codes** use the department's prefix: QM-0012, ACT-0004, DEC-0001. The prefix is the letters button in **Settings > Departments**. Check them before printing: a prefix can't change once its stickers are in use. If an item moves to another department for good, change its Department in the app; the sticker keeps its code.

**First time (about 20 minutes)**
1. Paste in `Assets.gs` (Part 1.1), deploy a new version, reload the Sheet and run **WWSC Tags > Set up tabs**. It adds the Assets and Asset_Log tabs and gives every department a prefix.
2. Add Central (CEN) and No 2 (NO2) in **Settings > Places**.
3. Open **Me > Assets > Import**, choose **WWSC assets import.xlsx**, check the preview, and press **Import**. Importing the same file twice adds nothing.
   - The file comes from the *2 Stock Count* tab. Tracked items are marked yellow, with the reason in *Why tracked*. Change any Kind you disagree with before importing.
   - The tribe props have no place yet: set it when you find them.

**Tagging as you go** (three ways; use whichever suits the moment)
- **With the laptop and printer:** in the Register, filter (for example QM + *No tag yet*), press **Tag and print**, then stick each sticker on the item named under its code.
- **Adding a new item:** press **+ Add an item**, fill in *What is it?*, *Size or measurement* and *Colour, brand or model*. The app joins them into the name on the sticker ("Tarp, 2 m × 2 m, blue"); edit it freely. Check the sticker preview, then press **Save and print sticker**.
- **One item already in the register:** open it and press **Print a sticker now**.
- **Away from the printer:** print a stack of blank stickers in **Blank stickers** first. Stick one on an item, scan it in **Assets > Scan**, and tap the item it is on.

**Sticker size:** choose it in the **Sticker size** box (in the Register, the item screen and Blank stickers). The laptop remembers the choice. In Chrome's print window, set the same paper size and scale 100%:

| Size | For | Paper size | Roll |
|---|---|---|---|
| **Hang tag** 29 × 38 mm | For 3 × 5 cm hang tags tied to assets. Code and a short name. Stick the top edge at the far end so the hole stays clear | 29 × 38 mm | 29 mm roll (DK-22210) |
| **Small** 29 × 45 mm | Small items: walkie-talkies, tools. Code and a short name, no department line | 29 × 45 mm | 29 mm roll (DK-22210) |
| **Standard** 29 × 62 mm | Most items. Name up to about 4 lines, plus the department | 29 × 62 mm | DK-11209 labels, or the 29 mm roll |
| **Large** 50 × 65 mm | Big items and bins. Bigger QR and name | 50 × 65 mm | 50 mm roll, DK-22223 (same as Tag A) |

**How to print:** on the laptop with the QL-800, choose the size, then press **Save and print sticker** (new item), **Print a sticker now** (one item), **Tag and print** (a filtered batch) or **Set aside and print** (blank stickers). Chrome's print window opens: pick **QL-800**, the matching paper size, scale 100%, then **Print**. Print one test sticker before a big batch.

**Moving an item** (between storerooms, or between camp sites): scan its sticker in Assets > Scan (or find it in the Register), then **Move**. For a counted item, enter how many: the rest stays, and the part moved joins the same item at the new place.

**Look up** in the Scan tab also reads asset stickers, without signal, and shows the item, place and condition.

**Opening an item** shows its details first: department, place, quantity, condition, tag, and whether any are lent out (*4 lent out · 7 in*, with who has them and when they're due). Under that: **Move** and **Edit details**. Lending happens in **Lend & Return**, not here.

**Deleting an item** (Admin only): open it, press **Edit details**, then **Delete this item** at the bottom. Only for an item added by mistake: if it was thrown away or lost, set its condition to **Retired** or **Missing** instead, so its history stays. An item that is lent out can't be deleted. The Asset_Log keeps a line for every deleted item, and its code is never given out again.

**Everything is recorded** in the Asset_Log tab: every add, edit, tag, move, lend, return, loss and delete, with who and when.

## Lend & Return (QM team: Admin and Quartermaster)

A separate page on Home (and under **Me**), for lending assets and getting them back. It's called *Lend out* and *Return* so it's never mixed up with the bag-drop **Check-in**.

The page has three tabs: **Lend out**, **Return** (with a red count when something is overdue) and **Report**.

**Lend out** covers all three cases:

| Case | How |
|---|---|
| **From a storeroom**, someone borrows it | **Lend out** shows every item in the register with how many are free. Narrow it by department or place, type part of the name, or press **Scan** for the sticker. Tap the item. Type the **Name**, pick the **Department** only if it helps (optional), choose **Due back**, press **Lend out**. |
| **At camp**, someone borrows it | The same. The item stays at its camp in the register; the loan shows who has it. |
| **Between camps** (Nomad lends to Murni) | Pick an item that is at a camp site: a **Going to** box appears. Choose **Lend to Murni (another camp)**. The item moves to Murni in the register while it's lent. When it comes back, **Return > Back at Nomad**; or tick **Keep it at Murni for good**. To send something from a storeroom to camp, use **Move** in Assets (or the lorry tags), not lending. |

- **Several items at once:** tick each one in the list (or press **Scan** and scan them one after another), then press **Next** on the dark bar. Set how many of each counted item, type the name once, and press **Lend out 3 items**. Each item becomes its own line in *Return*, so they can come back at different times. Lending to another camp is one item at a time.
- **Counted items** can be lent in part: 4 of 11 tube leashes. The search shows how many are free. Each line shows how many are free.
- **Something not in the register** (a ladder, an extension cord): **Lend out > Something not in the register**, then type what it is.
- **Due back:** *Today 9 pm* (the default), *Tomorrow 9 pm*, *No due time*, or *Pick a time*. Past due, it shows red on this page and on Home.

**Return** lists everything still to collect back, overdue first. Scan the sticker, or type the item or the person's name, then press **Return** on its line. Choose the condition (*OK*, *Needs repair*, *Broken*) and press **Confirm return**. For several, enter how many came back and how many are lost. Lost ones lower the count, or mark a tracked item **Missing**.

**Report:** what was lent in a period (*Today*, *Last 3 / 7 / 30 days*, *Everything*), by item or by person/camp. Totals: **Lent**, **Returned**, **Lost**, **To collect**. Each row shows who still has some. Tick *Only what is still to collect* for the chase-up list. **Download as a spreadsheet (.csv)** gives one line per loan.

Every loan is a row in the **Asset_Loans** tab (made by itself the first time). Rows are never deleted: *Status* says Out or Returned, with who and when.

## Updating the app later

- **Undo check-in (Admin and Quartermaster):** on the Check-in list, an item in *Checked in* has an **↶ Undo check-in** button. It puts the item back to *Waiting* and frees its tag, with a note saying who undid it and when. Not possible once the item has been scanned onto a lorry: unload it (or undo that scan) first.

- **Trip details:** each trip has *Lorry size* (1-ton, 3-ton, or type your own), *Tailgate*, *Pick-up* and *Drop-off* date and time, and a *Note*. They show on the trip card, the Scan lorry list, Home and the trip report. Older Sheets get the new columns (Size, Tailgate, Note, Arrive_Date, Arrive_Time) the first time a trip is saved. Pick-up places such as Subang Idaman or Gereja must be added as places in Settings before they can be route stops.

- **Logo files:** `logo-32.png`, `logo-64.png`, `logo-192.png`, `logo-512.png`, `icon-maskable-512.png` and `apple-touch-icon.png` in `app/` are the WWSC logo for the header, sign-in screen and phone home-screen icon. Upload them with the other app files. A phone that already added the app to its home screen may keep the old icon until the app is removed and added again.

- **Server files (`server/`):** paste the new contents into the matching Apps Script file, then **Deploy > Manage deployments > (pencil) > Version: New version > Deploy**. Then reload the Sheet once and run **WWSC Tags > Set up tabs**: it adds any new columns, and touches nothing else.
- **App files (`app/`):** upload the changed files to GitHub (**Add file > Upload files**) and commit. **Don't upload `config.js` again**, or your URL is replaced by the placeholder.
- Phones pick up the new version the second time they open the app. If one looks stuck, close it fully and open it again.

## Rebuilding the demo (only after changing a .gs file)

The demo runs the real server code in the browser. After changing anything in `server/`, run:

```
python3 tools/build-demo.py
```

This rewrites `app/demo-server.js`. Upload that file to GitHub too.
