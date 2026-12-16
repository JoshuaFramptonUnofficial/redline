import { useState, type ReactNode } from "react";
import {
  Download,
  FolderOpen,
  Heart,
  LayoutGrid,
  LayoutList,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import {
  EmptyState,
  NoticeBar,
  PageHeader,
  ScanFileRow,
  SectionTitle,
  StatCell,
} from "@/parts/blocks";
import {
  Badge,
  Button,
  Chips,
  Confirm,
  Field,
  HoverText,
  IconButton,
  Menu,
  ProgressRing,
  RadioGroup,
  Segmented,
  Select,
  Sheet,
  Switch,
  TextArea,
  TextField,
  TickBox,
} from "@/parts/controls";
import { Tile, TileGrid, TileList, TileRow, type TileState } from "@/parts/tile";
import { cn } from "@/lib/utils";
import picture11 from "./pictures/05-revive-11.jpg";
import picture12 from "./pictures/05-revive-12.jpg";
import picture13 from "./pictures/05-revive-13.jpg";
import picture14 from "./pictures/05-revive-14.jpg";

/** The states of the frame that this page lets the user switch. The app owns them, because the frame reads them. */
export interface FrameDemo {
  notice: "none" | "info" | "warning" | "critical";
  offline: boolean;
  playReady: boolean;
  playRunning: boolean;
  playWarning: boolean;
  glass: boolean;
  pushed: boolean;
}

export interface PartsPageProps {
  demo: FrameDemo;
  onDemoChange(next: FrameDemo): void;
  className?: string;
}

// The one mod on this page (docs/PLAN-02-THE-PARTS.md, D15): Project 05 Revive, shown with
// four pictures from its own website. No made-up mod is shown in the window.
const MOD = { title: "Project 05 Revive", creator: "Joshua Frampton", version: "2.2.1" };
const PICTURES = [picture11, picture12, picture13, picture14];

const INSTALLED_OFF: TileState = {
  installed: true,
  on: false,
  kind: "mod",
  update: false,
  marked: false,
  needsNewerGame: false,
  installing: null,
  favourite: false,
  scanned: false,
  gameRunning: false,
};

/** Every row of the table in docs/DESIGN-LANGUAGE.md 4.3, then what the tile looks like where it is not installed. */
const TILE_SAMPLES: { caption: string; state: TileState }[] = [
  { caption: "On", state: { ...INSTALLED_OFF, on: true } },
  { caption: "Off", state: INSTALLED_OFF },
  { caption: "On, scanned", state: { ...INSTALLED_OFF, on: true, scanned: true } },
  { caption: "Off, scanned", state: { ...INSTALLED_OFF, scanned: true } },
  { caption: "Update waiting", state: { ...INSTALLED_OFF, on: true, update: true, scanned: true } },
  { caption: "Marked", state: { ...INSTALLED_OFF, on: true, marked: true } },
  {
    caption: "Missing parts",
    state: { ...INSTALLED_OFF, on: true, kind: "pack", missingParts: true },
  },
  { caption: "Pulled as unsafe", state: { ...INSTALLED_OFF, on: true, pulledUnsafe: true } },
  { caption: "Needs newer game", state: { ...INSTALLED_OFF, installed: false, needsNewerGame: true } },
  { caption: "Installing", state: { ...INSTALLED_OFF, installed: false, installing: 40 } },
  { caption: "Favourite", state: { ...INSTALLED_OFF, on: true, favourite: true } },
  { caption: "Game running", state: { ...INSTALLED_OFF, on: true, gameRunning: true } },
  { caption: "Not installed", state: { ...INSTALLED_OFF, installed: false } },
];

/** The small tiles of Home (5.1): the picture, the outline and the marks only. */
const SMALL_SAMPLES: { caption: string; state: TileState }[] = [
  { caption: "Small, on", state: { ...INSTALLED_OFF, on: true, scanned: true } },
  { caption: "Small, off", state: INSTALLED_OFF },
  { caption: "Small, favourite", state: { ...INSTALLED_OFF, on: true, favourite: true } },
  { caption: "Small, update", state: { ...INSTALLED_OFF, on: true, update: true } },
];

const ROW_SAMPLES: { caption: string; state: TileState }[] = [
  { caption: "On", state: { ...INSTALLED_OFF, on: true, scanned: true } },
  { caption: "Off", state: INSTALLED_OFF },
  { caption: "Update waiting", state: { ...INSTALLED_OFF, on: true, update: true } },
  { caption: "Marked", state: { ...INSTALLED_OFF, on: true, marked: true } },
  {
    caption: "Missing parts",
    state: { ...INSTALLED_OFF, on: true, kind: "pack", missingParts: true },
  },
  { caption: "Needs newer game", state: { ...INSTALLED_OFF, installed: false, needsNewerGame: true } },
];

const NOTICE_OPTIONS = [
  { id: "none", label: "None" },
  { id: "info", label: "Info" },
  { id: "warning", label: "Warning" },
  { id: "critical", label: "Critical" },
];

const COLOURS = [
  { name: "Window", swatch: "bg-window" },
  { name: "Card", swatch: "bg-card" },
  { name: "Raised", swatch: "bg-raised" },
  { name: "Line", swatch: "bg-line" },
  { name: "Text", swatch: "bg-text" },
  { name: "Second", swatch: "bg-second" },
  { name: "Red", swatch: "bg-red" },
  { name: "Amber", swatch: "bg-amber" },
  { name: "Green", swatch: "bg-green" },
];

const SHEET_CATEGORIES = ["General", "Updates", "Downloads", "Storage", "Appearance"];
const SHEET_ROWS = ["Frosted glass", "Auto-update", "Defender scan", "Crash reports"];

/** One sample with its name under it. */
function Sample({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-9 items-center">{children}</div>
      <span className="text-small text-second">{label}</span>
    </div>
  );
}

/** A row of the Settings sheet's shape: a name and what it switches. */
function Setting({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-body text-text">{label}</span>
      {children}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <SectionTitle>{title}</SectionTitle>
      {children}
    </section>
  );
}

/** A box around a sample, so its own edges show. */
function Box({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-2xl border border-line p-4", className)}>{children}</div>
  );
}

interface DemoTileProps {
  caption: string;
  start: TileState;
  picture: string;
  small?: boolean;
}

/** A tile whose switch, update button and heart work: the page is for trying the parts. */
function DemoTile({ caption, start, picture, small = false }: DemoTileProps) {
  const [state, setState] = useState<TileState>(start);
  const patch = (next: Partial<TileState>) => setState((current) => ({ ...current, ...next }));
  return (
    <figure className="flex flex-col gap-2">
      <Tile
        {...MOD}
        picture={picture}
        state={state}
        size={small ? "small" : "normal"}
        onOpen={() => {}}
        onToggle={(on) => patch({ on })}
        onUpdate={() => patch({ update: false })}
        onFavourite={(favourite) => patch({ favourite })}
      />
      <figcaption className={small ? "sr-only" : "text-small text-second"}>{caption}</figcaption>
    </figure>
  );
}

function DemoRow({ caption, start, picture }: DemoTileProps) {
  const [state, setState] = useState<TileState>(start);
  const patch = (next: Partial<TileState>) => setState((current) => ({ ...current, ...next }));
  return (
    <div className="flex flex-col gap-2">
      <TileRow
        {...MOD}
        picture={picture}
        state={state}
        onOpen={() => {}}
        onToggle={(on) => patch({ on })}
        onUpdate={() => patch({ update: false })}
        onFavourite={(favourite) => patch({ favourite })}
      />
      <span className="sr-only">{caption}</span>
    </div>
  );
}

/** Every part in every state, for trying them in the real window. A developer's page (PLAN-02 D8). */
export function PartsPage({ demo, onDemoChange, className }: PartsPageProps) {
  const change = (patch: Partial<FrameDemo>) => onDemoChange({ ...demo, ...patch });

  const [chips, setChips] = useState<string[]>(["creature", "sound-pack"]);
  const [view, setView] = useState("tiles");
  const [sort, setSort] = useState("popular");
  const [contact, setContact] = useState("");
  const [notes, setNotes] = useState("");
  const [mail, setMail] = useState("");
  const [search, setSearch] = useState("");
  const [startOn, setStartOn] = useState<string | null>("home");
  const [mine, setMine] = useState(true);
  const [gameBugs, setGameBugs] = useState(false);
  const [shown, setShown] = useState("all");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetSwitches, setSheetSwitches] = useState([true, false, true, false]);
  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <div className={cn("flex flex-col gap-6 pb-28", className)}>
      <PageHeader title="Parts" size="page" />

      <Section title="Frame">
        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <div className="flex flex-col gap-2">
            <span className="text-small text-second">Notice</span>
            <Segmented
              label="Notice"
              options={NOTICE_OPTIONS}
              value={demo.notice}
              onChange={(id) => change({ notice: id as FrameDemo["notice"] })}
            />
          </div>
          <Setting label="Offline">
            <Switch
              checked={demo.offline}
              onChange={(offline) => change({ offline })}
              label="Offline"
            />
          </Setting>
          <Setting label="Play ready">
            <Switch
              checked={demo.playReady}
              onChange={(playReady) => change({ playReady })}
              label="Play ready"
            />
          </Setting>
          <Setting label="Game running">
            <Switch
              checked={demo.playRunning}
              onChange={(playRunning) => change({ playRunning })}
              label="Game running"
            />
          </Setting>
          <Setting label="Play warning">
            <Switch
              checked={demo.playWarning}
              onChange={(playWarning) => change({ playWarning })}
              label="Play warning"
            />
          </Setting>
          <Setting label="Frosted glass">
            <Switch checked={demo.glass} onChange={(glass) => change({ glass })} label="Frosted glass" />
          </Setting>
          <Button variant="plain" onClick={() => change({ pushed: true })}>
            Push a page
          </Button>
        </div>
      </Section>

      <Section title="Type">
        <div className="grid grid-cols-[96px_minmax(0,1fr)] items-baseline gap-x-6 gap-y-4">
          <span className="text-small text-second">Headline</span>
          <div className="flex flex-col gap-2">
            <span className="headline text-page-title">Page title</span>
            <span className="headline text-section">Section title</span>
            <span className="headline text-label tracking-label">Button and label</span>
          </div>
          <span className="text-small text-second">Reading</span>
          <div className="flex max-w-[720px] flex-col gap-2">
            <span className="text-name">Mod name</span>
            <span className="text-body leading-[21px]">
              Body text runs at 14 on a 21 pixel line. A description of a mod is reading text,
              and so is a news post.
            </span>
            <span className="text-small text-second">Small text</span>
          </div>
          <span className="text-small text-second">Number</span>
          <div className="flex flex-wrap items-center gap-6">
            <span className="numeral flex items-center gap-2 text-[28px]">
              <Download className="size-4 text-second" aria-hidden="true" />
              12.4k
            </span>
            <span className="numeral flex items-center gap-2 text-section">
              <MessageSquare className="size-4 text-second" aria-hidden="true" />3
            </span>
            <span className="numeral flex items-center gap-2 text-body">
              <RefreshCw className="size-4 text-second" aria-hidden="true" />
              2.2.1
            </span>
          </div>
        </div>
        <ul className="flex flex-wrap gap-x-6 gap-y-3">
          {COLOURS.map((colour) => (
            <li key={colour.name} className="flex items-center gap-2">
              <span className={cn("size-8 rounded-lg border border-line", colour.swatch)} />
              <span className="text-small text-second">{colour.name}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Controls">
        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <Sample label="Primary">
            <Button variant="primary">Install</Button>
          </Sample>
          <Sample label="Plain">
            <Button variant="plain">Browse</Button>
          </Sample>
          <Sample label="With icon">
            <Button variant="plain" icon={Download}>
              Update
            </Button>
          </Sample>
          <Sample label="Disabled">
            <Button variant="primary" disabled>
              Install
            </Button>
          </Sample>
          <Sample label="Icon button">
            <IconButton icon={Heart} label="Favourite" />
          </Sample>
          <Sample label="Active">
            <IconButton icon={Heart} label="Favourited" active />
          </Sample>
          <Sample label="Disabled">
            <IconButton icon={RefreshCw} label="Update" disabled />
          </Sample>
        </div>

        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <Setting label="On">
            <Switch checked onChange={() => {}} label="On" />
          </Setting>
          <Setting label="Off">
            <Switch checked={false} onChange={() => {}} label="Off" />
          </Setting>
          <Setting label="Off, disabled">
            <Switch checked={false} onChange={() => {}} label="Off, disabled" disabled />
          </Setting>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-small text-second">Chips</span>
          <Chips
            label="Kind"
            options={[
              { id: "creature", label: "Creature" },
              { id: "tripod-skin", label: "Tripod skin" },
              { id: "sound-pack", label: "Sound pack" },
              { id: "map", label: "Map" },
              { id: "tool", label: "Tool" },
            ]}
            value={chips}
            onChange={setChips}
          />
        </div>

        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <div className="flex flex-col gap-2">
            <span className="text-small text-second">View</span>
            <Segmented
              label="View"
              options={[
                { id: "tiles", label: "Tiles", icon: LayoutGrid },
                { id: "list", label: "List", icon: LayoutList },
              ]}
              value={view}
              onChange={setView}
            />
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-small text-second">Sort</span>
            <Segmented
              label="Sort"
              options={[
                { id: "popular", label: "Popular" },
                { id: "downloads", label: "Downloads" },
                { id: "newest", label: "Newest" },
                { id: "updated", label: "Updated" },
              ]}
              value={sort}
              onChange={setSort}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
          <Field label="Contact" htmlFor="parts-contact">
            <TextField
              id="parts-contact"
              value={contact}
              onChange={setContact}
              placeholder="Mail or Discord"
            />
          </Field>
          <Field label="Mail address" required htmlFor="parts-mail" error={mail ? null : "Needed to write back"}>
            <TextField id="parts-mail" value={mail} onChange={setMail} />
          </Field>
          <Field label="Search" htmlFor="parts-search">
            <TextField
              id="parts-search"
              value={search}
              onChange={setSearch}
              leadingIcon={Search}
              placeholder="Search"
            />
          </Field>
          <Field label="Start on" htmlFor="parts-start">
            <Select
              label="Start on"
              options={[
                { id: "home", label: "Home" },
                { id: "mods", label: "My Mods" },
                { id: "browse", label: "Browse" },
              ]}
              value={startOn}
              onChange={setStartOn}
            />
          </Field>
          <Field label="Notes" htmlFor="parts-notes">
            <TextArea
              id="parts-notes"
              value={notes}
              onChange={setNotes}
              placeholder="What happened?"
              rows={3}
            />
          </Field>
        </div>

        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <TickBox checked={mine} onChange={setMine} label="My reports" />
          <TickBox checked={gameBugs} onChange={setGameBugs} label="Game bugs" />
          <RadioGroup
            name="parts-shown"
            label="Show"
            options={[
              { id: "all", label: "All mods" },
              { id: "installed", label: "Installed" },
            ]}
            value={shown}
            onChange={setShown}
          />
        </div>

        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <Sample label="Menu">
            <Menu
              trigger={<IconButton icon={MoreHorizontal} label="More" />}
              items={[
                { id: "open", label: "Open folder", icon: FolderOpen },
                { id: "remove", label: "Remove", icon: Trash2, danger: true },
              ]}
              onSelect={(id) => {
                if (id === "remove") setConfirmOpen(true);
              }}
            />
          </Sample>
          <Sample label="Sheet">
            <Button variant="plain" onClick={() => setSheetOpen(true)}>
              Open sheet
            </Button>
          </Sample>
          <Sample label="Confirm">
            <Button variant="plain" onClick={() => setConfirmOpen(true)}>
              Remove?
            </Button>
          </Sample>
          <Sample label="Hover text">
            <HoverText text="Hover text is one sentence of 75 characters at most.">
              <Button variant="plain">Hover here</Button>
            </HoverText>
          </Sample>
          <Sample label="Installing">
            <div className="flex flex-col items-center gap-1">
              <ProgressRing value={40} />
              <span className="numeral text-small text-second">40%</span>
            </div>
          </Sample>
          {[
            { label: "Three", count: 3 },
            { label: "Twelve", count: 12 },
            { label: "Over ninety-nine", count: 120 },
          ].map((badge) => (
            <Sample key={badge.label} label={badge.label}>
              <span className="relative inline-flex size-10 items-center justify-center rounded-lg bg-raised">
                <LayoutGrid className="size-5 text-text" aria-hidden="true" />
                <span className="absolute top-0 right-0">
                  <Badge count={badge.count} />
                </span>
              </span>
            </Sample>
          ))}
        </div>
      </Section>

      <Section title="Blocks">
        <div className="grid gap-4 lg:grid-cols-2">
          <Box>
            <PageHeader
              title="My Mods"
              actions={
                <>
                  <TextField value={search} onChange={setSearch} leadingIcon={Search} placeholder="Search" />
                  <Segmented
                    label="View"
                    options={[
                      { id: "tiles", label: "Tiles", icon: LayoutGrid },
                      { id: "list", label: "List", icon: LayoutList },
                    ]}
                    value={view}
                    onChange={setView}
                  />
                </>
              }
            />
          </Box>
          <Box>
            <PageHeader
              title="Mod page"
              size="section"
              onBack={() => {}}
              actions={
                <>
                  <IconButton icon={Heart} label="Favourite" />
                  <Button variant="plain" icon={RefreshCw}>
                    Update
                  </Button>
                  <Switch checked onChange={() => {}} label="On" />
                </>
              }
            />
          </Box>
          <Box className="flex h-56 items-center justify-center">
            <EmptyState title="No mods yet" action={{ label: "Browse", onClick: () => {} }} />
          </Box>
          <Box className="flex flex-wrap items-start gap-4">
            <StatCell icon={Download} value="12.4k" unit="Downloads" />
            <StatCell icon={MessageSquare} value={3} unit="Open reports" />
            <StatCell icon={RefreshCw} value="2 Dec" unit="Updated" />
          </Box>
          <Box className="flex max-w-[720px] flex-col gap-2">
            <NoticeBar
              detail="Correa Tripod Skin, Correa Uberpod Horns"
              action={{ label: "Install missing parts", onClick: () => {} }}
            >
              Missing parts of this mod
            </NoticeBar>
            <NoticeBar tone="plain" role="status">
              Windows Defender couldn&apos;t scan this file.
            </NoticeBar>
          </Box>
          <Box className="max-w-[720px]">
            <ScanFileRow
              onScan={async () => ({ outcome: "clean", fileName: "Project-05-Revive.wotwmod" })}
            />
          </Box>
        </div>
      </Section>

      <Section title="Tile">
        <TileGrid>
          {TILE_SAMPLES.map((sample, index) => (
            <DemoTile
              key={sample.caption}
              caption={sample.caption}
              start={sample.state}
              picture={PICTURES[index % PICTURES.length]}
            />
          ))}
        </TileGrid>
        <TileGrid min={200}>
          {SMALL_SAMPLES.map((sample, index) => (
            <DemoTile
              key={sample.caption}
              caption={sample.caption}
              start={sample.state}
              picture={PICTURES[index % PICTURES.length]}
              small
            />
          ))}
        </TileGrid>
      </Section>

      <Section title="List view">
        <TileList>
          {ROW_SAMPLES.map((sample, index) => (
            <DemoRow
              key={sample.caption}
              caption={sample.caption}
              start={sample.state}
              picture={PICTURES[index % PICTURES.length]}
            />
          ))}
        </TileList>
      </Section>

      <Sheet
        title="A sheet"
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        footer={
          <>
            <Button variant="plain" onClick={() => setSheetOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => setSheetOpen(false)}>
              Save
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-[144px_minmax(0,1fr)] gap-6">
          <nav className="flex flex-col gap-1">
            {SHEET_CATEGORIES.map((name, index) => (
              <span
                key={name}
                className={cn(
                  "rounded-lg px-3 py-2 text-body",
                  index === 0 ? "bg-raised text-text" : "text-second",
                )}
              >
                {name}
              </span>
            ))}
          </nav>
          <div className="flex flex-col gap-2">
            {SHEET_ROWS.map((name, index) => (
              <div
                key={name}
                className="flex items-center justify-between rounded-lg border border-line bg-raised px-4 py-3"
              >
                <span className="text-body">{name}</span>
                <Switch
                  checked={sheetSwitches[index] ?? false}
                  onChange={(checked) =>
                    setSheetSwitches((current) =>
                      current.map((value, position) => (position === index ? checked : value)),
                    )
                  }
                  label={name}
                />
              </div>
            ))}
          </div>
        </div>
      </Sheet>

      <Confirm
        title="Remove?"
        open={confirmOpen}
        confirmLabel="Remove"
        cancelLabel="Cancel"
        onConfirm={() => setConfirmOpen(false)}
        onCancel={() => setConfirmOpen(false)}
      >
        Project 05 Revive is taken out of the game's Mods folder.
      </Confirm>
    </div>
  );
}
