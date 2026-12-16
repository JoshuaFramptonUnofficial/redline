#!/usr/bin/env node
/**
 * Make the signed test catalogue that Redline is developed against, plus the
 * Ed25519 test signing key.
 *
 * Outputs are resolved relative to this script, so any working folder works:
 *   fixtures/catalogue/catalogue.json  the signed catalogue envelope
 *   fixtures/catalogue/dev.key.json    the test signing key
 *   fixtures/catalogue/dev.pub         the matching public key, one base64 line
 *
 * Usage:
 *   node scripts/make-test-catalogue.mjs           (re)generate the catalogue
 *   node scripts/make-test-catalogue.mjs --check   verify the three files, write nothing
 *
 * The signing key is a public test fixture, not a secret: a release build of
 * the launcher never trusts it.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Fixed facts of the fixture catalogue
// ---------------------------------------------------------------------------

const CATALOGUE_FILE_NAME = "catalogue.json";
const DEV_BROWSE_FILE_NAME = "dev-browse.json";
const KEY_FILE_NAME = "dev.key.json";
const PUB_FILE_NAME = "dev.pub";

const SCHEMA_VERSION = 1;
const GENERATED_AT = "2026-12-13T12:00:00Z";
const CATALOGUE_NUMBER = 12;
const KEY_ID = "dev";

const OLDEST_BUILD = 27170000;
const CURRENT_BUILD = 27174492;
const NEWEST_BUILD = 27180000;

const FILES_HOST = "https://files.wotwmods.download";
const FALLBACK_HOST = "https://fallback.example.invalid";
const DONATION_LINK = "https://ko-fi.com/example";

const ED25519_KEY_BYTES = 32; // JWK "x" (public) and "d" (seed) are both 32 bytes
const ED25519_SIGNATURE_BYTES = 64; // RFC 8032 Ed25519 signatures are 64 bytes
const ENVELOPE_PREFIX = '{"payload":';

const BUILDS = [
  { build: OLDEST_BUILD, date: "2026-11-10", label: null },
  { build: CURRENT_BUILD, date: "2026-11-30", label: "current" },
  { build: NEWEST_BUILD, date: "2026-12-18", label: "in test" },
];

const STATUS = [
  {
    level: "info",
    message: "The catalogue refreshes hourly, so fresh uploads can take up to an hour to appear.",
    until: null,
  },
  {
    level: "warning",
    message: "The EU mirror moves to a new data centre on 14 December and downloads may be slow for part of the day.",
    until: "2026-12-14",
  },
  {
    level: "critical",
    message: "Game build 27170000 is no longer supported. Update the game before installing anything from this catalogue.",
    until: null,
  },
];

const NEWS = [
  {
    id: "winter-showcase-2026",
    title: "Winter Build Showcase",
    date: "2026-12-06",
    picture: `${FILES_HOST}/pics/winter-showcase-2026/1.webp`,
    body:
      "Twelve builders show what the November build made possible, from working funiculars to a full marketplace street. " +
      "Voting stays open until the end of the month and the winners are featured on the front page.",
  },
  {
    id: "november-site-update",
    title: "November Site Update",
    date: "2026-11-28",
    picture: null,
    body:
      "The upload queue is faster after the backend move, and mod pages now show which builds each version was made for. " +
      "Report anything odd in the usual thread.",
  },
];

// Every fixture listing. Versions are made for the current build unless a
// version spec sets gameBuild itself. All names, addresses and numbers are
// made up.
const LISTING_SPECS = [
  {
    // The stand-in for a big real mod, with co-owners and a donation link.
    id: "ironclad.tripod",
    kind: "mod",
    category: "alien",
    title: "Ironclad Tripod",
    creator: "Bramwell Harker",
    description:
      "A heavily armoured walker with a riveted hull and a steam whistle that carries across the whole map. " +
      "It seats a full crew and carries a swivel gun on the top deck. Handling is slow by design, so plan routes before rolling out.",
    coOwners: ["Rook Saddleworth", "Ilya Fern"],
    screenshotCount: 3,
    donationLink: DONATION_LINK,
    versions: [
      {
        version: "2.2.0",
        date: "2026-11-12",
        notes: "First release for build 27174492. New hull plating set and a reworked boiler loop.",
        sizeBytes: 318000000,
        fallback: true,
      },
      {
        version: "2.2.1",
        date: "2026-12-05",
        notes: "Fixes the whistle firing twice on hosted games and a crash when the swivel gun reloaded mid-shot.",
        sizeBytes: 322500000,
        fallback: false,
      },
    ],
  },
  {
    // Carries the brokenForBuilds fixture: unusable on the oldest known build.
    id: "sandspire.watchtower",
    kind: "mod",
    category: "item",
    title: "Sandspire Watchtower",
    creator: "Petra Onyel",
    description:
      "Adds a climbable watchtower to the dunes outside the first settlement. " +
      "Scouts posted at the top spot incoming raiders much earlier. The ladder creaks, which is entirely intentional.",
    screenshotCount: 1,
    brokenForBuilds: [OLDEST_BUILD],
    versions: [
      {
        version: "1.0.2",
        date: "2026-10-18",
        notes: "Adjusts ladder hand positions and trims the collision box at the trapdoor.",
        sizeBytes: 8400000,
        fallback: true,
      },
    ],
  },
  {
    id: "loom.uniform.skins",
    kind: "mod",
    category: "civilian_skin",
    title: "Loom Uniform Skins",
    creator: "Ada Veriko",
    description:
      "A set of work uniforms for the townsfolk based on the loom house palette. " +
      "Twelve colour variants are included, from faded indigo to brick red. Every skin fits all adult civilian models.",
    screenshotCount: 2,
    versions: [
      {
        version: "1.4.0",
        date: "2026-11-21",
        notes: "Adds four winter coat variants and fixes a sleeve seam on the brick red roll.",
        sizeBytes: 46200000,
        fallback: false,
      },
    ],
  },
  {
    id: "cinderworks.relay",
    kind: "mod",
    category: "probe",
    title: "Cinderworks Relay Drone",
    creator: "Sef Marrow",
    description:
      "A small scout drone that follows the player and pins ruins onto the map. " +
      "It folds into a backpack when not needed. The battery is generous but the frame dislikes water.",
    screenshotCount: 2,
    versions: [
      {
        version: "2.3.0",
        date: "2026-12-01",
        notes: "Reworks the waypoint beacons and halves battery drain while idling.",
        sizeBytes: 12800000,
        fallback: true,
      },
    ],
  },
  {
    // The notWorkingOn fixture: the newest version is marked broken on the
    // current build, the older one carries no mark.
    id: "echoveil.radio",
    kind: "mod",
    category: "sound_pack",
    title: "Echoveil Radio",
    creator: "Tomas Grell",
    description:
      "Replaces the ambient tracks with forty minutes of dusty radio loops recorded between stations. " +
      "Volume blends with the weather and the time of day. A static layer can be toggled from the config file.",
    screenshotCount: 1,
    versions: [
      {
        version: "1.6.0",
        date: "2026-11-15",
        notes: "Adds twelve new loops and a proper fade-out at dawn.",
        sizeBytes: 214000000,
        fallback: true,
        notWorkingOn: [],
      },
      {
        version: "1.7.0",
        date: "2026-12-08",
        notes: "New station sweep intro and a stereo widening pass. Marked broken until the audio mixer update lands.",
        sizeBytes: 231500000,
        fallback: false,
        notWorkingOn: [CURRENT_BUILD],
      },
    ],
  },
  {
    // The pulled fixture for "removed": the old version was taken down, the
    // newest is fine.
    id: "gravelmaw",
    kind: "mod",
    category: "creature",
    title: "Gravelmaw",
    creator: "June Okafor",
    description:
      "A burrowing pack hunter that nests under rocky overhangs. It ambushes stray scouts and drags them back to its den. " +
      "Taming is possible but rarely wise.",
    screenshotCount: 2,
    versions: [
      {
        version: "1.0.0",
        date: "2026-09-30",
        notes: "Initial release.",
        sizeBytes: 156000000,
        fallback: false,
        pulled: "removed",
      },
      {
        version: "1.1.0",
        date: "2026-11-24",
        notes: "Reworks the den layout and stops the pounce animation clipping through dunes.",
        sizeBytes: 163700000,
        fallback: true,
      },
    ],
  },
  {
    // The pulled fixture for "unsafe": same shape, different reason.
    id: "nightglass.tripod",
    kind: "mod",
    category: "tripod_skin",
    title: "Nightglass Tripod Reskin",
    creator: "Rhea Calloway",
    description:
      "Smoked glass reskins for the three war machine classes. Includes matching hood ornaments and glowing seam textures. " +
      "The performance cost on mid range cards is negligible.",
    screenshotCount: 2,
    versions: [
      {
        version: "2.0.0",
        date: "2026-10-05",
        notes: "First pass of the smoked glass set for all three classes.",
        sizeBytes: 58300000,
        fallback: false,
        pulled: "unsafe",
      },
      {
        version: "2.1.0",
        date: "2026-11-28",
        notes: "Adds glowing seams and fixes the hood ornament floating on the scout class.",
        sizeBytes: 61900000,
        fallback: true,
      },
    ],
  },
  {
    id: "martian.horns.core",
    kind: "mod",
    category: "script",
    title: "Martian Horns Core",
    creator: "Yusuf Bran",
    description:
      "The core script that drives horn shading and attachment points for the Martian Horns set. " +
      "The rig and every variant pack depend on it. It is safe to install on its own.",
    screenshotCount: 1,
    versions: [
      {
        version: "2.0.1",
        date: "2026-11-20",
        notes: "Fixes the attachment lookup when the rig loads before the core.",
        sizeBytes: 2100000,
        fallback: false,
      },
    ],
  },
  {
    id: "martian.horns.rig",
    kind: "mod",
    category: "creature",
    title: "Martian Horns Rig",
    creator: "Yusuf Bran",
    packOnly: true,
    description:
      "Creature rig and mesh for the Martian Horns set. Provides the head and neck bones that horn pieces snap onto. " +
      "Requires the core script to be present.",
    screenshotCount: 1,
    versions: [
      {
        version: "1.1.3",
        date: "2026-11-20",
        notes: "Rebalances the neck bones so long horns stop clipping the ground.",
        sizeBytes: 88400000,
        fallback: true,
      },
    ],
  },
  {
    // Two fixtures in one: the newest version is made for the newest known
    // build (too new for players on the current build) while the older one
    // works there, and the pack below is pinned to that older 0.3.0.
    id: "martian.horns.variants",
    kind: "mod",
    category: "alien_skin",
    title: "Martian Horns Variants",
    creator: "Yusuf Bran",
    packOnly: true,
    description:
      "Optional horn styles for the Martian Horns set: swept, curled and broken. " +
      "Each style can be mixed per creature from the dressing menu.",
    screenshotCount: 1,
    versions: [
      {
        version: "0.3.0",
        date: "2026-11-22",
        notes: "Adds the curled style and trims the poly count of the swept horns.",
        sizeBytes: 24600000,
        fallback: true,
      },
      {
        version: "0.4.0",
        gameBuild: NEWEST_BUILD,
        date: "2026-12-11",
        notes: "Adds the broken style and retunes shading for the new lighting in the December test build.",
        sizeBytes: 27900000,
        fallback: false,
      },
    ],
  },
  {
    // The pack fixture: two required parts and one optional part, each of
    // which is a listing of its own.
    id: "martian.horns.pack",
    kind: "pack",
    category: "creature",
    title: "Martian Horns Pack",
    creator: "Yusuf Bran",
    description:
      "The complete Martian Horns set in one download: core script, creature rig and the horn styles. " +
      "The pack is pinned to variants 0.3.0 so the look matches the promo shots. " +
      "Install the pack first and let the launcher fetch the parts.",
    screenshotCount: 3,
    parts: [
      { modId: "martian.horns.core", required: true },
      { modId: "martian.horns.rig", required: true },
      { modId: "martian.horns.variants", required: false },
    ],
    versions: [
      {
        version: "1.2.0",
        date: "2026-11-26",
        notes: "Bundles core 2.0.1, rig 1.1.3 and variants 0.3.0 to match the promo screenshots.",
        sizeBytes: 402000000,
        fallback: true,
      },
    ],
  },
  {
    id: "tool.modswitcher",
    kind: "tool",
    category: "tool",
    title: "ModSwitcher",
    creator: "Quinn Adeyemi",
    description:
      "A small desktop utility that swaps active mod folders without touching the game install. " +
      "Profiles can be exported and shared with other players. Run it from the launcher or on its own.",
    screenshotCount: 1,
    startFile: "ModSwitcher.exe",
    versions: [
      {
        version: "4.0.1",
        date: "2026-12-03",
        notes: "Fixes profile export failing on paths with spaces.",
        sizeBytes: 5300000,
        fallback: false,
      },
    ],
  },
  {
    // A tool whose creator named no start file.
    id: "tool.scenepack",
    kind: "tool",
    category: "tool",
    title: "ScenePack Editor",
    creator: "Mara Lindqvist",
    description:
      "A scene editor for staging screenshots and replay cutscenes. " +
      "Scenes save as a single file that drops straight into any mod. The window layout is remembered between sessions.",
    screenshotCount: 2,
    startFile: null,
    versions: [
      {
        version: "2.5.0",
        date: "2026-11-18",
        notes: "Adds timeline scrubbing and remembers the window layout.",
        sizeBytes: 18700000,
        fallback: true,
      },
    ],
  },
];

// Real-only developer window catalogue: Project 05 Revive alone, using its real
// description, version history and screenshot slots from 2005/wotw-mods-site.
// No made-up mod is shown in the real window (docs/PLAN-04-BROWSE-AND-MOD-PAGE.md, D1).
const DEV_BROWSE_BUILDS = [
  { build: 26369083, date: "2026-11-03", label: null },
  { build: 26748874, date: "2026-11-20", label: null },
  { build: CURRENT_BUILD, date: "2026-11-30", label: "current" },
];

const DEV_BROWSE_LISTINGS = [
  {
    id: "legacy05.module3-active-26369083",
    kind: "mod",
    category: "creature",
    title: "Project 05 Revive",
    creator: "Joshua Frampton",
    description:
      "A mod for bringing back the original 2005 tripods from previous versions, completely overhauled to include all the features requested and more!\n\n" +
      "Model credit: EldeBH and Flipswitch Games from a previous game build. Screenshots by @tripodzzzz.\n\n" +
      "Requires Windows x64 and game build 26748874 or newer, tested on build 27174492. " +
      "This mod is not officially endorsed by the game or Paramount.",
    screenshotCount: 4,
    // A placeholder of the right shape (11 characters), not a real video. The thumbnail is null
    // so the plain play tile shows; the real picture copy comes from the server.
    video: { youtubeId: "REVIVE-demo", title: "Project 05 Revive: placeholder video", thumbnail: null },
    versions: [
      {
        version: "2.0.0",
        gameBuild: 26748874,
        date: "2026-11-20",
        notes:
          "Lightning-storm arrival and ground-rise sequence.\n" +
          "Original drain needle, cages and tentacles.\n" +
          "Original 2005 aliens with hatch emergence and crawling.\n" +
          "2005 probe visuals, original blue heat rays, and 2005 horn options (H).",
        sizeBytes: 0,
        fallback: false,
      },
      {
        version: "2.2.0",
        gameBuild: CURRENT_BUILD,
        date: "2026-12-06",
        notes:
          "Bigger storm before a tripod rises, cracking ground hole with dust and smoke, and the rising music is back.\n" +
          "2005 tripods can rise out of both lakes and vary rise spots; probes can grab people inside houses; alien lunge deals damage; brighter first-person spotlights.\n" +
          "Fixed the giant head and red cap after rising, Uberpod death freezes, probe control lag, tentacle bindings, footprints, and heat ray tubes.",
        sizeBytes: 0,
        fallback: false,
      },
      {
        version: "2.2.1",
        gameBuild: CURRENT_BUILD,
        date: "2026-12-07",
        notes:
          "Tripods that rose can move and be piloted again. They walk after the rise, and the rise horn now sounds just before they start moving.\n" +
          "The tripod's idle animation after the rise is a bit slower.",
        sizeBytes: 826446301,
        bundleSha256: "08ebc3d1b97383d48f9d09f5b0d74517fbf3bb45b3c1483dafbef0f6bcd7b93e",
        fallbackUrl:
          "https://github.com/JoshuaFramptonUnofficial/05-revive/releases/download/v2.2.1/Project-05-Revive-v2.2.1.wotwmod",
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function resolvePaths() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const fixtureDir = join(scriptDir, "..", "fixtures", "catalogue");
  return {
    dir: fixtureDir,
    catalogue: join(fixtureDir, CATALOGUE_FILE_NAME),
    devBrowse: join(fixtureDir, DEV_BROWSE_FILE_NAME),
    key: join(fixtureDir, KEY_FILE_NAME),
    publicKey: join(fixtureDir, PUB_FILE_NAME),
  };
}

// ---------------------------------------------------------------------------
// Key handling
// ---------------------------------------------------------------------------

function base64UrlToBase64(value) {
  return Buffer.from(value, "base64url").toString("base64");
}

function base64ToBase64Url(value) {
  return Buffer.from(value, "base64").toString("base64url");
}

function isBase64OfByteLength(value, byteLength) {
  return typeof value === "string" && !/\s/.test(value) && Buffer.from(value, "base64").length === byteLength;
}

function generateKeyMaterial() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    keyId: KEY_ID,
    publicKey: base64UrlToBase64(publicKey.export({ format: "jwk" }).x),
    privateKey: base64UrlToBase64(privateKey.export({ format: "jwk" }).d),
  };
}

function readKeyPairFile(path) {
  const key = JSON.parse(readFileSync(path, "utf8"));
  if (!key || key.keyId !== KEY_ID) {
    throw new Error(`${KEY_FILE_NAME}: expected keyId "${KEY_ID}"`);
  }
  if (!isBase64OfByteLength(key.publicKey, ED25519_KEY_BYTES)) {
    throw new Error(`${KEY_FILE_NAME}: publicKey must be base64 of ${ED25519_KEY_BYTES} bytes`);
  }
  if (!isBase64OfByteLength(key.privateKey, ED25519_KEY_BYTES)) {
    throw new Error(`${KEY_FILE_NAME}: privateKey must be base64 of the ${ED25519_KEY_BYTES}-byte seed`);
  }
  return key;
}

function writeKeyFiles(paths, key) {
  const keyFile = { keyId: key.keyId, publicKey: key.publicKey, privateKey: key.privateKey };
  writeFileSync(paths.key, JSON.stringify(keyFile, null, 2) + "\n", "utf8");
  writeFileSync(paths.publicKey, key.publicKey, "utf8");
}

// Loads the existing key, or makes a new one on first run. An existing key is
// never overwritten.
function loadOrCreateKeys(paths) {
  if (existsSync(paths.key)) {
    const key = readKeyPairFile(paths.key);
    // Only restore dev.pub if it went missing; the key itself stays untouched.
    if (!existsSync(paths.publicKey)) {
      writeFileSync(paths.publicKey, key.publicKey, "utf8");
    }
    return { key, generated: false };
  }
  const key = generateKeyMaterial();
  writeKeyFiles(paths, key);
  return { key, generated: true };
}

function privateKeyObjectFor(key) {
  return createPrivateKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: base64ToBase64Url(key.publicKey),
      d: base64ToBase64Url(key.privateKey),
    },
    format: "jwk",
  });
}

function publicKeyObjectFor(publicKeyBase64) {
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: base64ToBase64Url(publicKeyBase64) },
    format: "jwk",
  });
}

// ---------------------------------------------------------------------------
// Payload construction
// ---------------------------------------------------------------------------

function slug(id) {
  return id.replaceAll(".", "-");
}

function fileNameFor(listing, versionSpec) {
  const extension = listing.kind === "tool" ? ".zip" : ".wotwmod";
  return `${slug(listing.id)}-${versionSpec.version}${extension}`;
}

function fileUrlFor(listing, versionSpec) {
  return `${FILES_HOST}/mods/${listing.id}/${versionSpec.version}/${fileNameFor(listing, versionSpec)}`;
}

// Hash of the id, the version and the file name so it stays stable per file.
function bundleSha256For(listing, versionSpec) {
  const hashInput = `${listing.id}:${versionSpec.version}:${fileNameFor(listing, versionSpec)}`;
  return createHash("sha256").update(hashInput, "utf8").digest("hex");
}

function screenshotsFor(listingId, count) {
  return Array.from({ length: count }, (_, index) => `${FILES_HOST}/pics/${listingId}/${index + 1}.webp`);
}

function toVersion(listing, versionSpec) {
  const version = {
    version: versionSpec.version,
    gameBuild: versionSpec.gameBuild ?? CURRENT_BUILD,
    date: versionSpec.date,
    notes: versionSpec.notes,
    bundleSha256: versionSpec.bundleSha256 ?? bundleSha256For(listing, versionSpec),
    sizeBytes: versionSpec.sizeBytes,
    fileUrl: fileUrlFor(listing, versionSpec),
    fallbackUrl:
      versionSpec.fallbackUrl ??
      (versionSpec.fallback
        ? `${FALLBACK_HOST}/mods/${listing.id}/${versionSpec.version}/${fileNameFor(listing, versionSpec)}`
        : null),
    pulled: versionSpec.pulled ?? null,
    notWorkingOn: versionSpec.notWorkingOn ?? [],
  };
  // Only a tool carries startFile; for mods and packs the field stays absent.
  if (listing.kind === "tool") {
    version.startFile = listing.startFile ?? null;
  }
  return version;
}

function toListing(listingSpec) {
  const listing = {
    id: listingSpec.id,
    kind: listingSpec.kind,
    category: listingSpec.category,
    title: listingSpec.title,
    creator: listingSpec.creator,
    description: listingSpec.description,
    coOwners: listingSpec.coOwners ?? [],
    screenshots: screenshotsFor(listingSpec.id, listingSpec.screenshotCount),
    parts: listingSpec.parts ?? [],
    addons: [],
    donationLink: listingSpec.donationLink ?? null,
    brokenForBuilds: listingSpec.brokenForBuilds ?? [],
    versions: listingSpec.versions.map((versionSpec) => toVersion(listingSpec, versionSpec)),
  };
  // Optional: only a listing with a video carries the key; absent means no video.
  if (listingSpec.video) {
    listing.video = listingSpec.video;
  }
  // Optional: only a pack's own part carries the key (true); absent means "not pack-only".
  if (listingSpec.packOnly) {
    listing.packOnly = true;
  }
  return listing;
}

function buildPayload() {
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: GENERATED_AT,
    number: CATALOGUE_NUMBER,
    status: STATUS,
    news: NEWS,
    builds: BUILDS,
    listings: LISTING_SPECS.map(toListing),
  };
}

function buildDevBrowsePayload() {
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: GENERATED_AT,
    number: 1,
    status: [],
    news: [],
    builds: DEV_BROWSE_BUILDS,
    listings: DEV_BROWSE_LISTINGS.map(toListing),
  };
}

// ---------------------------------------------------------------------------
// Signing and verification
// ---------------------------------------------------------------------------

function signPayloadText(payloadText, key) {
  return sign(null, Buffer.from(payloadText, "utf8"), privateKeyObjectFor(key)).toString("base64");
}

function envelopeTextFor(payload, key) {
  const payloadText = JSON.stringify(payload);
  const value = signPayloadText(payloadText, key);
  return `{"payload":${payloadText},"signature":${JSON.stringify({ keyId: KEY_ID, value })}}\n`;
}

// Walk the payload JSON value character by character to find where it ends. A
// reader cannot just search for the signature marker, because a payload
// string could in principle contain it.
function findPayloadEnd(text) {
  let position = ENVELOPE_PREFIX.length;
  let depth = 0;
  let inString = false;
  let escaped = false;
  while (position < text.length) {
    const character = text[position];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
    } else if (character === '"') {
      inString = true;
    } else if (character === "{" || character === "[") {
      depth += 1;
    } else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth === 0) {
        return position + 1;
      }
    }
    position += 1;
  }
  throw new Error(`${CATALOGUE_FILE_NAME}: could not find the end of the payload`);
}

// Checks catalogue.json the way a reader would: split the envelope, keep the
// payload bytes exact, and verify the Ed25519 signature over them.
function verifyCatalogueFile(filePath, fileName, expectedPublicKeyBase64) {
  const text = readFileSync(filePath, "utf8");
  if (!text.startsWith(ENVELOPE_PREFIX)) {
    throw new Error(`${fileName}: does not start with ${ENVELOPE_PREFIX}`);
  }
  if (text.includes("\r")) {
    throw new Error(`${fileName}: contains CR; line endings must be LF`);
  }
  if (!text.endsWith("\n") || text.endsWith("\n\n")) {
    throw new Error(`${fileName}: must end with exactly one LF`);
  }

  const payloadEnd = findPayloadEnd(text);
  const payloadText = text.slice(ENVELOPE_PREFIX.length, payloadEnd);
  if (JSON.stringify(JSON.parse(payloadText)) !== payloadText) {
    throw new Error(`${fileName}: payload is not compact JSON.stringify output`);
  }
  if (text[payloadEnd] !== ",") {
    throw new Error(`${fileName}: payload is not followed by the signature object`);
  }

  // The trailer must be exactly `,"signature":{"keyId":"dev","value":"<base64>"}}\n`.
  const trailerMatch = text
    .slice(payloadEnd)
    .match(/^,"signature":\{"keyId":"dev","value":"([A-Za-z0-9+/]+={0,2})"\}\}\n$/);
  if (!trailerMatch) {
    throw new Error(`${fileName}: trailer must be ,"signature":{{"keyId":"${KEY_ID}","value":"<base64>"}}`);
  }
  const signatureValue = trailerMatch[1];
  if (!isBase64OfByteLength(signatureValue, ED25519_SIGNATURE_BYTES)) {
    throw new Error(`${fileName}: signature value must be base64 of ${ED25519_SIGNATURE_BYTES} bytes`);
  }

  const payloadBytes = Buffer.from(payloadText, "utf8");
  const signatureBytes = Buffer.from(signatureValue, "base64");
  const verified = verify(null, payloadBytes, publicKeyObjectFor(expectedPublicKeyBase64), signatureBytes);
  if (!verified) {
    throw new Error(`${fileName}: signature does not verify against the dev public key`);
  }

  const payload = JSON.parse(payloadText);
  if (payload.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`${fileName}: unexpected schemaVersion`);
  }
  if (!Array.isArray(payload.listings)) {
    throw new Error(`${fileName}: listings must be an array`);
  }
  return payload;
}

// Verifies every output file against the key, exactly as a reader would.
function verifyOutputs(paths) {
  const key = readKeyPairFile(paths.key);
  const published = readFileSync(paths.publicKey, "utf8");
  if (published !== key.publicKey) {
    throw new Error(`${PUB_FILE_NAME}: does not match the publicKey in ${KEY_FILE_NAME}`);
  }
  const payload = verifyCatalogueFile(paths.catalogue, CATALOGUE_FILE_NAME, key.publicKey);
  const devBrowsePayload = verifyCatalogueFile(paths.devBrowse, DEV_BROWSE_FILE_NAME, key.publicKey);
  return { key, payload, devBrowsePayload };
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function countListingsByKind(payload) {
  const counts = { mod: 0, pack: 0, tool: 0 };
  for (const listing of payload.listings) {
    counts[listing.kind] += 1;
  }
  return counts;
}

function generate(paths) {
  mkdirSync(paths.dir, { recursive: true });
  const { key, generated } = loadOrCreateKeys(paths);
  writeFileSync(paths.catalogue, envelopeTextFor(buildPayload(), key), "utf8");
  writeFileSync(paths.devBrowse, envelopeTextFor(buildDevBrowsePayload(), key), "utf8");

  // Check the written files the way a reader would; a broken file must never
  // be left behind.
  const { payload, devBrowsePayload } = verifyOutputs(paths);
  const byKind = countListingsByKind(payload);
  if (generated) {
    console.log(`Generated a new Ed25519 test key at ${paths.key}`);
  }
  console.log(`Wrote ${paths.catalogue}`);
  console.log(`  ${byKind.mod} mods, ${byKind.pack} pack, ${byKind.tool} tools`);
  console.log(`Wrote ${paths.devBrowse} (${devBrowsePayload.listings.length} real listing)`);
  console.log("Self-check passed: both catalogues verify against dev.pub.");
}

function checkOnly(paths) {
  const { payload } = verifyOutputs(paths);
  const byKind = countListingsByKind(payload);
  const total = byKind.mod + byKind.pack + byKind.tool;
  console.log(`OK: signature verifies; ${total} listings (${byKind.mod} mods, ${byKind.pack} pack, ${byKind.tool} tools).`);
}

function main() {
  const paths = resolvePaths();
  if (process.argv.includes("--check")) {
    checkOnly(paths);
  } else {
    generate(paths);
  }
}

try {
  main();
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
