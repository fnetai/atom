// Plain gallery rendering every visual UI part in `src/shell/ui/` in all its states.
// Each state has its own hash address (`#badge/quiet`, `#action-menu/desktop`, etc.).

import { render, type ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { livePaused } from "../../src/shell/live";
import { ActionMenu, MoreButton } from "../../src/shell/ui/action-menu";
import { Badge } from "../../src/shell/ui/badge";
import { DocumentIcon, FolderIcon } from "../../src/shell/ui/folder-icon";
import {
  ActivityIcon,
  AlertIcon,
  AtomsIcon,
  Avatar,
  Banner,
  Button,
  Chevron,
  Hint,
  HomeIcon,
  BackLink,
  IconButton,
  InfoIcon,
  List,
  LiveBanner,
  Pane,
  PersonIcon,
  SearchIcon,
  Section,
  SettingsIcon,
  SideBar,
  SideBarIcon,
  SitesIcon,
  TabBar,
  TopBar,
  Waiting,
  WaitingIcon,
} from "../../src/shell/ui/components";
import { CheckIcon, Row } from "../../src/shell/ui/row";
import { Crumbs } from "../../src/shell/ui/crumbs";
import { Command, Door } from "../../src/shell/ui/door";
import { DraftBar } from "../../src/shell/ui/draft-bar";
import { Empty, EmptyView } from "../../src/shell/ui/empty-view";
import { Field } from "../../src/shell/ui/field";
import { Focus, FocusHead, type FocusNeighbour } from "../../src/shell/ui/focus";
import { PickerField, RadioGroup, Toggle } from "../../src/shell/ui/form-controls";
import {
  AppIcon,
  AtomKindIcon,
  BellIcon,
  BinIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  VaultIcon,
  CloseIcon,
  ColumnsViewIcon,
  DotsIcon,
  ExplorerViewIcon,
  ExternalIcon,
  KeyIcon,
  ListViewIcon,
  MoreIcon,
  PlusIcon,
  SessionsIcon,
  ShareIcon,
  StorageIcon,
  TilesViewIcon,
  TreeToggleIcon,
  MeaningIcon,
  UpdateIcon,
} from "../../src/shell/ui/icons";
import { AgentIcon } from "../../src/shell/ui/agent-icon";
import { KeyValue } from "../../src/shell/ui/key-value";
import { sideBar } from "../../src/shell/ui/layout";
import { ListDetail } from "../../src/shell/ui/list-detail";
import { NoteLink } from "../../src/shell/ui/note-link";
import { TextDiff } from "../../src/shell/ui/text-diff";
import { SegmentedControl } from "../../src/shell/ui/segmented";
import { SelectionBar } from "../../src/shell/ui/selection-bar";
import { Sheet } from "../../src/shell/ui/sheet";
import { ListSplit, Split, SplitHandle } from "../../src/shell/ui/split";
import { TagChip } from "../../src/shell/ui/tag-chip";
import { Foot, UndoToast } from "../../src/shell/ui/undo-toast";
import { VirtualList } from "../../src/shell/ui/virtual-list";

type SupportsFocusAnswer = "yes" | "not yet" | "does not apply";

interface Specimen {
  id: string;
  part: PartName;
  state: string;
  render: (isolated: boolean, atPart: boolean) => ComponentChildren;
}

const PART_GROUPS = [
  { label: "Press", parts: ["Button", "IconButton", "MoreButton", "TagChip", "NoteLink"] },
  { label: "Rows", parts: ["List", "Row", "KeyValue", "VirtualList", "Icons", "Chevron", "Avatar"] },
  { label: "Fields", parts: ["Field", "Toggle", "RadioGroup", "PickerField", "SegmentedControl"] },
  {
    label: "Status",
    parts: ["Badge", "Banner", "LiveBanner", "DraftBar", "Empty", "EmptyView", "Waiting", "UndoToast", "SelectionBar", "Foot", "Hint", "Section"],
  },
  { label: "Sheets and menus", parts: ["ActionMenu", "Sheet", "Door", "Command"] },
  { label: "Frame", parts: ["TopBar", "BackLink", "TabBar", "SideBar", "Crumbs", "Pane", "ListDetail", "TextDiff", "Split", "ListSplit", "SplitHandle", "Focus", "FocusHead"] },
] as const;

type PartName = (typeof PART_GROUPS)[number]["parts"][number];

/**
 * Required per part: answers whether the part behaves as it should in Focus, the calm mode that
 * shows one folder alone. It has nothing to do with the keyboard's focus.
 */
const SUPPORTS_FOCUS: Record<PartName, SupportsFocusAnswer> = {
  Button: "does not apply",
  IconButton: "does not apply",
  MoreButton: "does not apply",
  TagChip: "does not apply",
  NoteLink: "does not apply",
  List: "does not apply",
  Row: "does not apply",
  KeyValue: "does not apply",
  VirtualList: "does not apply",
  Icons: "does not apply",
  Chevron: "does not apply",
  Avatar: "does not apply",
  Field: "does not apply",
  Toggle: "does not apply",
  RadioGroup: "does not apply",
  PickerField: "does not apply",
  SegmentedControl: "does not apply",
  Badge: "does not apply",
  Banner: "does not apply",
  LiveBanner: "does not apply",
  DraftBar: "does not apply",
  Empty: "does not apply",
  EmptyView: "does not apply",
  Waiting: "does not apply",
  UndoToast: "yes",
  SelectionBar: "yes",
  Foot: "yes",
  Hint: "yes",
  Section: "does not apply",
  ActionMenu: "yes",
  Sheet: "does not apply",
  Door: "does not apply",
  Command: "does not apply",
  TopBar: "yes",
  BackLink: "yes",
  TabBar: "yes",
  SideBar: "yes",
  Crumbs: "yes",
  Pane: "yes",
  ListDetail: "not yet",
  TextDiff: "not yet",
  Split: "yes",
  ListSplit: "not yet",
  SplitHandle: "yes",
  Focus: "yes",
  FocusHead: "yes",
};

const noop = () => {};

function slugOf(specimenId: string): string {
  const slash = specimenId.indexOf("/");
  return slash === -1 ? specimenId : specimenId.slice(0, slash);
}

function LiveBannerSpecimen({ isolated }: { isolated: boolean }) {
  useEffect(() => {
    if (!isolated) return;
    const prev = livePaused.value;
    livePaused.value = true;
    return () => {
      livePaused.value = prev;
    };
  }, [isolated]);
  if (!isolated) {
    return (
      <a class="parts-block-link" href="#live-banner/paused">
        Show
      </a>
    );
  }
  return <LiveBanner />;
}

function HintSpecimen({ isolated }: { isolated: boolean }) {
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isolated) return;
    const btn = boxRef.current?.querySelector<HTMLButtonElement>(".side-toggle");
    if (!btn) return;
    btn.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false }));
    return () => {
      btn.dispatchEvent(new PointerEvent("pointerleave", { bubbles: false }));
    };
  }, [isolated]);
  return (
    <div class="parts-frame-box" ref={boxRef}>
      <SideBar
        brand="avioos"
        search={{ label: "Search", shortcut: "⌘K", onClick: noop }}
        places={SAMPLE_PLACES}
        settings={{ current: false, dot: false, onClick: noop }}
        you={{ name: "Alex", current: false, onClick: noop }}
        rail
        toggle={{ label: "Show side bar", key: { shown: "⌃⌘S", aria: "Control+Meta+S" }, onClick: noop }}
      />
      <Hint rail />
    </div>
  );
}

function ActionMenuSpecimen({
  mode,
  autoOpen,
  withChecks = true,
  long = false,
}: {
  mode: "desktop" | "phone" | "auto";
  autoOpen: boolean;
  withChecks?: boolean;
  long?: boolean;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [showHidden, setShowHidden] = useState(true);
  const [showDates, setShowDates] = useState(false);
  const [wrapSub, setWrapSub] = useState(true);
  const [log, setLog] = useState("None yet");
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (autoOpen) setOpen(true);
  }, [autoOpen]);

  const record = (label: string) => {
    setLog(label);
    setCount(c => c + 1);
  };

  const resolvedMode = mode === "auto" ? (sideBar.value ? "desktop" : "phone") : mode;

  const mainItems = long
    ? [
        {
          id: "open-long",
          label: "Open Quarterly financial projections and regional planning notes 2026.md",
          dataAction: "open-long",
          onSelect: () => record("Open long"),
        },
        {
          id: "sub-long",
          label: "Open with an alternate application",
          dataAction: "sub-long",
          onSelect: () => record("Sub long"),
          sub: {
            label: "Other editors and preview tools",
            items: [
              {
                key: "md-long",
                label: "Markdown editor with side-by-side preview",
                dataAction: "sub-md-long",
                onSelect: () => record("Markdown long"),
              },
            ],
          },
        },
        {
          id: "publish-long",
          label: "Publish to organization portal",
          disabled: true,
          hint: "Owner or admin only",
          dataAction: "publish-long",
          onSelect: () => record("Publish long"),
        },
      ]
    : withChecks
      ? [
          { id: "open", label: "Open", hint: "Return", dataAction: "open", onSelect: () => record("Open") },
          {
            id: "open-with",
            label: "Open with…",
            dataAction: "open-with",
            onSelect: () => record("Open with"),
            sub: {
              label: "Other editors",
              items: [{ key: "md", label: "Markdown editor", dataAction: "sub-md", onSelect: () => record("Markdown editor") }],
            },
          },
          {
            id: "hidden",
            label: "Show hidden",
            checked: showHidden,
            dataAction: "show-hidden",
            onSelect: () => {
              setShowHidden(v => !v);
              record("Toggle hidden");
            },
          },
          {
            id: "dates",
            label: "Show dates",
            checked: showDates,
            dataAction: "show-dates",
            onSelect: () => {
              setShowDates(v => !v);
              record("Toggle dates");
            },
            sub: {
              label: "More options",
              items: [
                {
                  key: "wrap",
                  label: "Wrap lines",
                  checked: wrapSub,
                  dataAction: "sub-wrap",
                  onSelect: () => {
                    setWrapSub(v => !v);
                    record("Toggle wrap");
                  },
                },
                { key: "locked", label: "Raw editor", disabled: true, hint: "Admin only", dataAction: "sub-locked", onSelect: () => record("Raw editor") },
              ],
            },
          },
          {
            id: "publish",
            label: "Publish",
            disabled: true,
            hint: "Owner only",
            dataAction: "publish",
            onSelect: () => record("Publish"),
          },
        ]
      : [
          { id: "open", label: "Open", hint: "Return", dataAction: "open", onSelect: () => record("Open") },
          { id: "rename", label: "Rename", hint: "F2", dataAction: "rename", onSelect: () => record("Rename") },
        ];

  return (
    <div class="parts-stage">
      <div class="parts-row">
        <Button buttonRef={triggerRef} kind="plain" expanded={open} onClick={() => setOpen(v => !v)}>
          {long ? "Open long menu" : resolvedMode === "phone" ? "Open phone menu" : withChecks ? "Open menu" : "Open plain menu"}
        </Button>
        <p class="parts-menu-log" data-menu-log="" data-menu-count={String(count)}>
          Last action: {log} ({count})
        </p>
      </div>
      {open ? (
        <ActionMenu
          label="Item actions"
          anchor={resolvedMode === "phone" ? "phone" : triggerRef.current ? { el: triggerRef.current } : { x: 24, y: 24 }}
          phoneHeader={{
            icon: <DocumentIcon />,
            title: long ? "Quarterly financial projections and regional planning notes 2026.md" : "Quarterly notes.md",
            subtitle: "Markdown document",
          }}
          onClose={() => setOpen(false)}
          groups={[
            { id: "main", items: mainItems },
            {
              id: "danger",
              items: [{ id: "bin", label: "Move to Bin", danger: true, dataAction: "bin", onSelect: () => record("Move to Bin") }],
            },
          ]}
        />
      ) : null}
    </div>
  );
}

function SheetSpecimen({
  variant,
  autoOpen,
}: {
  variant: "default" | "danger" | "field" | "busy";
  autoOpen: boolean;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (autoOpen) setOpen(true);
  }, [autoOpen]);
  const danger = variant === "danger";
  const busy = variant === "busy";
  const hasField = variant === "field";
  return (
    <div class="parts-row">
      <Button kind={danger ? "danger" : "plain"} onClick={() => setOpen(true)}>
        {danger ? "Open danger sheet" : hasField ? "Open field sheet" : busy ? "Open busy sheet" : "Open sheet"}
      </Button>
      {open ? (
        <Sheet
          title={danger ? "Move item to Bin?" : hasField ? "Rename folder" : busy ? "Saving changes" : "Rename folder"}
          under="My Atoms"
          cancel="Cancel"
          focus={hasField ? "field" : undefined}
          primary={{
            label: danger ? "Move to Bin" : busy ? "Saving" : "Save",
            danger,
            busy,
            onClick: () => setOpen(false),
          }}
          onClose={() => setOpen(false)}
        >
          {hasField ? (
            <Field label="Folder name" defaultValue="Quarterly notes" />
          ) : (
            <p>
              {danger
                ? "It stays in Bin for 30 days before permanent removal."
                : busy
                  ? "Waiting for the server to confirm your update."
                  : "Choose a new name for this folder."}
            </p>
          )}
        </Sheet>
      ) : null}
    </div>
  );
}

function SplitHandleSpecimen({ stuck = false }: { stuck?: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const restMin = stuck ? "100rem" : "10rem";
  const own = stuck ? "8rem" : "12rem";
  return (
    <div class="parts-split-box" ref={containerRef}>
      <div ref={paneRef} class="split-pane" style={{ "--split-min": "8rem", "--split-own": own, "--split-rest-min": restMin }}>
        <Pane id={stuck ? "parts-split-stuck-a" : "parts-split-a"} label="Leading pane">
          <Empty>{stuck ? "Fixed pane" : "Leading pane"}</Empty>
        </Pane>
      </div>
      <SplitHandle
        name={stuck ? "parts-standalone-stuck" : "parts-standalone"}
        side="start"
        own={own}
        min="8rem"
        restMin={restMin}
        label={stuck ? "Fixed divider" : "Resize leading pane"}
        paneRef={paneRef}
        containerRef={containerRef}
      />
      <div class="split-rest">
        <Pane id={stuck ? "parts-split-stuck-b" : "parts-split-b"} label="Trailing pane">
          <Empty>{stuck ? "No room to resize" : "Trailing pane"}</Empty>
        </Pane>
      </div>
    </div>
  );
}

function SegmentedSpecimen() {
  const [val, setVal] = useState<"runs" | "triggers" | "processes">("runs");
  const [fillVal, setFillVal] = useState<"runs" | "triggers" | "processes">("runs");
  const [view, setView] = useState<"explorer" | "columns" | "list">("columns");
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)", width: "100%" }}>
      <div>
        <SegmentedControl
          label="Activity view"
          value={val}
          onChange={setVal}
          options={[
            { id: "runs", label: "Runs", tabId: "parts-tab-runs", panelId: "parts-panel-runs" },
            { id: "triggers", label: "Triggers", tabId: "parts-tab-triggers", panelId: "parts-panel-triggers" },
            { id: "processes", label: "Processes", tabId: "parts-tab-processes", panelId: "parts-panel-processes" },
          ]}
        />
      </div>
      <SegmentedControl
        label="Activity view (fill)"
        fill
        value={fillVal}
        onChange={setFillVal}
        options={[
          { id: "runs", label: "Runs", tabId: "parts-fill-runs", panelId: "parts-fill-panel-runs" },
          { id: "triggers", label: "Triggers", tabId: "parts-fill-triggers", panelId: "parts-fill-panel-triggers" },
          { id: "processes", label: "Processes", tabId: "parts-fill-processes", panelId: "parts-fill-panel-processes" },
        ]}
      />
      <div>
        <SegmentedControl
          mode="group"
          label="View"
          value={view}
          onChange={next => setView(next)}
          options={[
            { id: "explorer", label: "Explorer", icon: () => <FolderIcon plain />, showLabel: true, dataView: "explorer" },
            { id: "columns", label: "Columns", icon: () => <FolderIcon />, showLabel: true, dataView: "columns" },
            { id: "list", label: "List", icon: () => <DocumentIcon />, showLabel: true, dataView: "list" },
          ]}
        />
      </div>
    </div>
  );
}

function BannerBusySpecimen() {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const btn = hostRef.current?.querySelector<HTMLButtonElement>(".banner-action");
    if (btn && btn.getAttribute("aria-busy") !== "true") btn.click();
  }, []);
  return (
    <div ref={hostRef}>
      <Banner tone="info" action={{ label: "Try again", onClick: noop, busyMs: 60_000 }}>
        Live updates paused — avioos can’t be reached.
      </Banner>
    </div>
  );
}

function FormControlsSpecimen({
  kind,
  autoOpen = false,
}: {
  kind: "toggle-off" | "toggle-on" | "toggle-busy" | "toggle-disabled" | "radio" | "radio-error" | "picker" | "picker-empty" | "picker-error" | "picker-open";
  autoOpen?: boolean;
}) {
  const [on, setOn] = useState(kind === "toggle-on" || kind === "toggle-disabled");
  const [choice, setChoice] = useState<string | undefined>(kind === "picker-empty" || kind === "picker-error" ? undefined : "weekly");
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (kind === "picker-open" && autoOpen) {
      hostRef.current?.querySelector<HTMLButtonElement>(".picker-trigger")?.click();
    }
  }, [kind, autoOpen]);
  const options = [
    { value: "daily", label: "Daily digest" },
    { value: "weekly", label: "Weekly summary" },
    { value: "monthly", label: "Monthly archive" },
    { value: "quarterly", label: "Quarterly report" },
    { value: "yearly", label: "Yearly backup" },
    { value: "never", label: "Never" },
  ];
  if (kind === "toggle-off" || kind === "toggle-on") {
    return (
      <Toggle
        id={`parts-${kind}`}
        label="Keep drafts locally"
        description="Save unsaved text in this browser while offline."
        checked={on}
        onChange={setOn}
      />
    );
  }
  if (kind === "toggle-busy") {
    return <Toggle id="parts-toggle-busy" label="Sync notifications" checked={true} busy error="Could not reach the server." onChange={noop} />;
  }
  if (kind === "toggle-disabled") {
    return <Toggle id="parts-toggle-disabled" label="Managed by policy" description="This option cannot be changed here." checked={true} disabled onChange={noop} />;
  }
  if (kind === "radio") {
    return <RadioGroup id="parts-radio-default" name="parts-radio-default" label="Schedule" options={options.slice(0, 3)} value={choice} onChange={setChoice} />;
  }
  if (kind === "radio-error") {
    return (
      <RadioGroup
        id="parts-radio-error"
        name="parts-radio-error"
        label="Schedule"
        optional
        error="Choose one option."
        options={options.slice(0, 3)}
        value=""
        onChange={setChoice}
      />
    );
  }
  return (
    <div ref={hostRef}>
      <PickerField
        id={`parts-${kind}`}
        label="Cadence"
        sheetTitle="Choose cadence"
        description="Pick how often summaries arrive."
        error={kind === "picker-error" ? "Choose a cadence." : undefined}
        options={options}
        value={choice}
        onChange={setChoice}
      />
    </div>
  );
}

function ListDetailSpecimen({ initialSelected }: { initialSelected: "account" | null }) {
  const [selected, setSelected] = useState<"account" | "sessions" | null>(initialSelected);
  return (
    <div class="parts-frame-box">
      <ListDetail
        placeId={initialSelected === null ? "parts-ld-list" : "parts-ld"}
        placeTitle="Settings"
        selectedId={selected}
        onSelect={id => setSelected(id)}
        onBackToList={() => setSelected(null)}
        entries={[
          {
            id: "account",
            icon: <PersonIcon />,
            title: "Account",
            stateLine: "alex@example.test",
            sentence: "Manage your name and sign-in methods.",
            renderDetail: () => <Empty>Account details preview.</Empty>,
          },
          {
            id: "sessions",
            icon: <SessionsIcon />,
            title: "Sessions",
            stateLine: "2 active devices",
            sentence: "Review browsers currently signed in.",
            renderDetail: () => <Empty>Active sessions preview.</Empty>,
          },
        ]}
      />
    </div>
  );
}

const LONG_NAME = "Quarterly financial projections and regional planning notes 2026.md";

const SAMPLE_ITEMS = Array.from({ length: 24 }, (_, i) => ({ id: `row-${i}`, title: `Sample item ${String(i + 1).padStart(2, "0")}` }));

const SAMPLE_PLACES = [
  { id: "home", label: "Home", current: true, icon: <HomeIcon />, onClick: noop },
  { id: "waiting", label: "Waiting", badge: "2", ariaLabel: "Waiting, 2", current: false, icon: <WaitingIcon />, onClick: noop },
  { id: "atoms", label: "Atoms", current: false, icon: <AtomsIcon />, onClick: noop },
  { id: "sites", label: "Sites", current: false, icon: <SitesIcon />, onClick: noop },
  { id: "activity", label: "Activity", current: false, icon: <ActivityIcon />, onClick: noop },
];

const FOCUS_CHAPTERS: readonly FocusNeighbour[] = [
  { id: "ch3", name: "Chapter 3 — Waves" },
  { id: "ch4", name: "Chapter 4 — Optics" },
  { id: "ch5", name: "Chapter 5 — Quantum" },
];

function FocusSpecimen({
  variant,
}: {
  variant: "active" | "no-neighbours" | "long-title" | "loading-neighbours" | "failed-neighbours";
}) {
  const [active, setActive] = useState(true);
  const [chapterId, setChapterId] = useState("ch4");
  const [log, setLog] = useState("None yet");
  const [waiting, setWaiting] = useState(false);
  const pendingResolveRef = useRef<((list: readonly FocusNeighbour[]) => void) | null>(null);
  const current = FOCUS_CHAPTERS.find(c => c.id === chapterId) ?? FOCUS_CHAPTERS[1]!;

  if (variant === "no-neighbours") {
    return (
      <div class="parts-focus-box">
        <Focus
          active={active}
          name="Quarterly review"
          onLeave={() => {
            setActive(false);
            setLog("Left Focus");
          }}
        >
          <div class="parts-focus-body">
            <p>A calm sheet for something that is not a folder — here, a single reading note with no sibling menu.</p>
            {!active ? <Button onClick={() => setActive(true)}>Focus again</Button> : null}
          </div>
        </Focus>
      </div>
    );
  }

  if (variant === "long-title") {
    return (
      <div class="parts-focus-box">
        <Focus
          active
          name="Chapter 12 — Notes on long-baseline interferometry and atmospheric phase correction across mountain observatories"
          neighbours={() => FOCUS_CHAPTERS.map(c => ({ ...c, current: c.id === chapterId }))}
          onChoose={id => setChapterId(id)}
          onLeave={noop}
        >
          <div class="parts-focus-body">
            <p>Single-line ellipsis on wide screens, two lines with ellipsis on phones.</p>
          </div>
        </Focus>
      </div>
    );
  }

  if (variant === "loading-neighbours") {
    return (
      <div class="parts-focus-box">
        <Focus
          active={active}
          name={current.name}
          neighbours={() =>
            new Promise<readonly FocusNeighbour[]>(resolve => {
              setWaiting(true);
              pendingResolveRef.current = resolve;
            })
          }
          showAll={{
            label: "Show all chapters",
            onSelect: () => {
              setActive(false);
              setLog("Show all chapters");
            },
          }}
          onChoose={id => {
            setChapterId(id);
            setLog(`Chose ${id}`);
          }}
          onLeave={() => {
            setActive(false);
            setLog("Left Focus");
          }}
          leaveShortcut={{ shown: "⌥F", aria: "Alt+F" }}
        >
          <div class="parts-focus-body">
            <p>Held neighbour request: open the title menu, then deliver the list to verify focus moves to the checked item. Last action: {log}.</p>
            <Button
              kind="plain"
              disabled={!waiting}
              onClick={() => {
                const resolve = pendingResolveRef.current;
                pendingResolveRef.current = null;
                setWaiting(false);
                resolve?.(FOCUS_CHAPTERS.map(c => ({ ...c, current: c.id === chapterId })));
              }}
            >
              Deliver neighbours
            </Button>
          </div>
        </Focus>
      </div>
    );
  }

  if (variant === "failed-neighbours") {
    return (
      <div class="parts-focus-box">
        <Focus
          active={active}
          name={current.name}
          neighbours={() => Promise.reject(new Error("failed"))}
          showAll={{
            label: "Show all chapters",
            onSelect: () => {
              setActive(false);
              setLog("Show all chapters");
            },
          }}
          onLeave={() => {
            setActive(false);
            setLog("Left Focus");
          }}
          leaveShortcut={{ shown: "⌥F", aria: "Alt+F" }}
        >
          <div class="parts-focus-body">
            <p>Failing neighbour request: opening the title menu shows the disabled failure row and keeps focus inside the menu. Last action: {log}.</p>
          </div>
        </Focus>
      </div>
    );
  }

  return (
    <div class="parts-focus-box">
      <Focus
        active={active}
        name={current.name}
        neighbours={() => FOCUS_CHAPTERS.map(c => ({ ...c, current: c.id === chapterId }))}
        showAll={{
          label: "Show all chapters",
          onSelect: () => {
            setActive(false);
            setLog("Show all chapters");
          },
        }}
        onChoose={id => {
          setChapterId(id);
          setLog(`Chose ${id}`);
        }}
        onLeave={() => {
          setActive(false);
          setLog("Left Focus");
        }}
        leaveShortcut={{ shown: "⌥F", aria: "Alt+F" }}
      >
        <div class="parts-focus-body">
          <p>
            <strong>{current.name}</strong> — reading notes and figures inside the raised sheet. Last action: {log}.
          </p>
          {!active ? <Button onClick={() => setActive(true)}>Focus again</Button> : null}
        </div>
      </Focus>
    </div>
  );
}

const SPECIMENS: readonly Specimen[] = [
  // Press
  { id: "button/primary", part: "Button", state: "primary", render: () => <Button kind="primary" onClick={noop}>Save changes</Button> },
  { id: "button/plain", part: "Button", state: "plain", render: () => <Button kind="plain" onClick={noop}>Cancel</Button> },
  { id: "button/quiet", part: "Button", state: "quiet", render: () => <Button kind="quiet" onClick={noop}>Learn more</Button> },
  { id: "button/danger", part: "Button", state: "danger", render: () => <Button kind="danger" onClick={noop}>Move to Bin</Button> },
  { id: "button/small", part: "Button", state: "small", render: () => <Button kind="plain" size="small" onClick={noop}>Restore</Button> },
  { id: "button/disabled", part: "Button", state: "disabled", render: () => <Button kind="primary" disabled onClick={noop}>Unavailable</Button> },
  { id: "button/busy", part: "Button", state: "busy", render: () => <Button kind="primary" busy onClick={noop}>Saving</Button> },

  { id: "icon-button/default", part: "IconButton", state: "default", render: () => <IconButton label="Search" onClick={noop}><SearchIcon /></IconButton> },

  {
    id: "more-button/variants",
    part: "MoreButton",
    state: "variants",
   
    render: () => (
      <div class="parts-row">
        <MoreButton label="Row actions" variant="row" onClick={noop} />
        <MoreButton label="Phone actions" variant="phone" onClick={noop} />
        <MoreButton label="Bin actions" variant="bin" onClick={noop} />
      </div>
    ),
  },
  {
    id: "more-button/open",
    part: "MoreButton",
    state: "open",
   
    render: () => (
      <div class="parts-row">
        <MoreButton label="Row actions" variant="row" expanded onClick={noop} />
        <MoreButton label="Phone actions" variant="phone" expanded onClick={noop} />
        <MoreButton label="Bin actions" variant="bin" expanded onClick={noop} />
      </div>
    ),
  },
  {
    id: "more-button/disabled",
    part: "MoreButton",
    state: "disabled",
   
    render: () => (
      <div class="parts-row">
        <MoreButton label="Row actions" variant="row" disabled onClick={noop} />
        <MoreButton label="Phone actions" variant="phone" disabled onClick={noop} />
        <MoreButton label="Bin actions" variant="bin" disabled onClick={noop} />
      </div>
    ),
  },

  {
    id: "tag-chip/default",
    part: "TagChip",
    state: "default",
    render: () => (
      <div class="parts-row">
        <TagChip tag="heating" onPress={noop}>heating</TagChip>
        <TagChip tag="house" onPress={noop}>house</TagChip>
      </div>
    ),
  },
  {
    id: "tag-chip/long",
    part: "TagChip",
    state: "long",
    render: () => (
      <div class="parts-row">
        <TagChip tag="annual-boiler-maintenance-2027" onPress={noop}>annual-boiler-maintenance-2027</TagChip>
      </div>
    ),
  },
  {
    id: "note-link/default",
    part: "NoteLink",
    state: "default",
    render: () => (
      <div class="parts-row">
        <NoteLink onClick={noop}>Old heater notes</NoteLink>
      </div>
    ),
  },
  {
    id: "note-link/long",
    part: "NoteLink",
    state: "long",
    render: () => (
      <div class="parts-row">
        <NoteLink onClick={noop}>Annual boiler maintenance and radiator balance plan 2027</NoteLink>
      </div>
    ),
  },

  // Rows
  {
    id: "list/default",
    part: "List",
    state: "default",
   
    render: () => (
      <div class="parts-list-box">
        <List label="Sample list">
          <Row title="First item" detail="Updated today" icon={<DocumentIcon />} chevron onClick={noop} />
          <Row title="Second folder" detail="Folder" icon={<FolderIcon />} chevron onClick={noop} />
        </List>
      </div>
    ),
  },
  {
    id: "list/inset",
    part: "List",
    state: "inset",
   
    render: () => (
      <div class="parts-list-box">
        <div class="parts-ground-box">
          <List label="Inset list" inset>
            <Row title="Checked choice" checked onClick={noop} />
            <Row title="Waiting item" waiting onClick={noop} />
          </List>
        </div>
      </div>
    ),
  },

  {
    id: "row/states",
    part: "Row",
    state: "states",
   
    render: () => (
      <div class="parts-list-box">
        <List label="Row states">
          <Row title="Normal document" detail="Markdown" icon={<DocumentIcon />} chevron onClick={noop} />
          <Row title="Selected row" state="on" icon={<FolderIcon />} chevron onClick={noop} />
          <Row title="Checked row" checked onClick={noop} />
          <Row title="Waiting row" waiting onClick={noop} />
          <Row title="Accent action" action="accent" onClick={noop} />
          <Row title="Danger action" action="danger" onClick={noop} />
          <Row title="Disabled row" disabled detail="Unavailable" onClick={noop} />
          <Row title="Option row" option state="focus" onClick={noop} />
        </List>
      </div>
    ),
  },
  {
    id: "row/long",
    part: "Row",
    state: "long",
   
    render: () => (
      <div class="parts-list-box">
        <List label="Long row">
          <Row title={LONG_NAME} detail="Updated by Alex Rivera in Regional Planning Archive" icon={<DocumentIcon />} chevron onClick={noop} />
        </List>
      </div>
    ),
  },

  {
    id: "key-value/rows-wide",
    part: "KeyValue",
    state: "rows-wide",
   
    render: () => (
      <KeyValue
        look="rows"
        entries={[
          { key: "kind", label: "Kind", value: <>Markdown document</> },
          { key: "changed", label: "Changed", value: <>Today at 14:20</> },
          { key: "by", label: "Updated by", value: <bdi dir="auto">Alex Rivera</bdi>, quiet: true },
        ]}
      />
    ),
  },
  {
    id: "key-value/rows-narrow",
    part: "KeyValue",
    state: "rows-narrow",
   
    render: () => (
      <div class="parts-narrow-box">
        <KeyValue
          look="rows"
          entries={[
            { key: "kind", label: "Kind", value: <>Markdown document</> },
            { key: "changed", label: "Changed", value: <>Yesterday at 09:15</> },
          ]}
        />
      </div>
    ),
  },
  {
    id: "key-value/compact",
    part: "KeyValue",
    state: "compact",
   
    render: () => (
      <KeyValue
        look="compact"
        entries={[
          { key: "folder", label: "Folder", value: <bdi dir="auto">Archive</bdi> },
          { key: "count", label: "Items", value: <>12</> },
        ]}
      />
    ),
  },
  {
    id: "key-value/label-content",
    part: "KeyValue",
    state: "label-content",
   
    render: () => (
      <KeyValue
        look="rows"
        entries={[
          { key: "custom", labelContent: <bdi dir="auto">status_note</bdi>, value: <>Ready for review</> },
          { key: "blank", labelContent: <span class="kv-quiet"><bdi dir="auto">(no name)</bdi></span>, value: <>Untitled entry</> },
        ]}
      />
    ),
  },
  {
    id: "key-value/long-value-under",
    part: "KeyValue",
    state: "long-value-under",
   
    render: () => (
      <KeyValue
        look="rows"
        entries={[
          {
            key: "summary",
            label: "Summary",
            under: true,
            value: <bdi dir="auto">A long value placed beneath its name in a wide container so multi-line text starts cleanly at the leading edge.</bdi>,
          },
          { key: "short", label: "Kind", value: <>Markdown document</> },
        ]}
      />
    ),
  },

  {
    id: "virtual-list/default",
    part: "VirtualList",
    state: "default",
   
    render: () => {
      const boxRef = useRef<HTMLDivElement>(null);
      return (
        <div class="parts-vlist-box" ref={boxRef}>
          <VirtualList
            items={SAMPLE_ITEMS}
            keyOf={item => item.id}
            rowHeight={sideBar.value ? 56 : 66}
            role="list"
            ariaLabel="Sample virtual list"
            scrollContainerRef={boxRef}
            renderRow={item => <div class="parts-vlist-row">{item.title}</div>}
          />
        </div>
      );
    },
  },

  {
    id: "icons/all",
    part: "Icons",
    state: "all",
   
    render: () => (
      <div class="parts-icon-grid">
        <span class="parts-icon-cell"><HomeIcon />HomeIcon</span>
        <span class="parts-icon-cell"><AtomsIcon />AtomsIcon</span>
        <span class="parts-icon-cell"><FolderIcon />FolderIcon</span>
        <span class="parts-icon-cell"><FolderIcon plain />FolderIcon plain</span>
        <span class="parts-icon-cell"><DocumentIcon />DocumentIcon</span>
        <span class="parts-icon-cell"><AlertIcon />AlertIcon</span>
        <span class="parts-icon-cell"><InfoIcon />InfoIcon</span>
        <span class="parts-icon-cell"><SitesIcon />SitesIcon</span>
        <span class="parts-icon-cell"><SearchIcon />SearchIcon</span>
        <span class="parts-icon-cell"><SideBarIcon />SideBarIcon</span>
        <span class="parts-icon-cell"><WaitingIcon />WaitingIcon</span>
        <span class="parts-icon-cell"><AgentIcon />AgentIcon</span>
        <span class="parts-icon-cell"><ActivityIcon />ActivityIcon</span>
        <span class="parts-icon-cell"><SettingsIcon />SettingsIcon</span>
        <span class="parts-icon-cell"><CheckIcon />CheckIcon</span>
        <span class="parts-icon-cell"><VaultIcon />VaultIcon</span>
        <span class="parts-icon-cell"><PersonIcon />PersonIcon</span>
        <span class="parts-icon-cell"><MoreIcon />MoreIcon</span>
        <span class="parts-icon-cell"><ExternalIcon />ExternalIcon</span>
        <span class="parts-icon-cell"><AppIcon />AppIcon</span>
        <span class="parts-icon-cell"><CloseIcon />CloseIcon</span>
        <span class="parts-icon-cell"><ColumnsViewIcon />ColumnsViewIcon</span>
        <span class="parts-icon-cell"><ListViewIcon />ListViewIcon</span>
        <span class="parts-icon-cell"><TilesViewIcon />TilesViewIcon</span>
        <span class="parts-icon-cell"><ExplorerViewIcon />ExplorerViewIcon</span>
        <span class="parts-icon-cell"><TreeToggleIcon />TreeToggleIcon</span>
        <span class="parts-icon-cell"><ChevronUpIcon />ChevronUpIcon</span>
        <span class="parts-icon-cell"><ChevronDownIcon />ChevronDownIcon</span>
        <span class="parts-icon-cell"><PlusIcon />PlusIcon</span>
        <span class="parts-icon-cell"><DotsIcon />DotsIcon</span>
        <span class="parts-icon-cell"><SessionsIcon />SessionsIcon</span>
        <span class="parts-icon-cell"><ShareIcon />ShareIcon</span>
        <span class="parts-icon-cell"><UpdateIcon />UpdateIcon</span>
        <span class="parts-icon-cell"><MeaningIcon />MeaningIcon</span>
        <span class="parts-icon-cell"><BellIcon />BellIcon</span>
        <span class="parts-icon-cell"><StorageIcon />StorageIcon</span>
        <span class="parts-icon-cell"><KeyIcon />KeyIcon</span>
        <span class="parts-icon-cell"><AtomKindIcon kind="protected" />AtomKindIcon protected</span>
        <span class="parts-icon-cell"><AtomKindIcon kind="folder" />folder</span>
        <span class="parts-icon-cell"><AtomKindIcon kind="markdown" />markdown</span>
        <span class="parts-icon-cell"><AtomKindIcon kind="data" />data</span>
        <span class="parts-icon-cell"><AtomKindIcon kind="text" />text</span>
        <span class="parts-icon-cell"><AtomKindIcon kind="document" />document</span>
        <span class="parts-icon-cell"><AtomKindIcon kind="markdown" large />large</span>
        <span class="parts-icon-cell"><BinIcon />BinIcon</span>
        <span class="parts-icon-cell"><BinIcon large />BinIcon large</span>
      </div>
    ),
  },

  { id: "chevron/default", part: "Chevron", state: "default", render: () => <div class="parts-row"><Chevron /><Chevron left /></div> },
  { id: "avatar/default", part: "Avatar", state: "default", render: () => <div class="parts-row"><Avatar name="Alex Rivera" /><Avatar name="Sam" /><Avatar name={undefined} /></div> },
  { id: "avatar/compact", part: "Avatar", state: "compact", render: () => <Avatar name="Alex Rivera" compact /> },
  { id: "avatar/small", part: "Avatar", state: "small", render: () => <div class="parts-row"><Avatar name="Grace Baker" size="small" /><Avatar name={"E\u0301lodie"} size="small" /><Avatar name={"A" + "\u0301".repeat(40)} size="small" /><Avatar name="👨‍👩‍👧‍👦 Dev" size="small" /><Avatar name="ﬃnch" size="small" /></div> },

  // Fields
  { id: "field/default", part: "Field", state: "default", render: () => <Field label="Folder name" placeholder="Quarterly notes" /> },
  { id: "field/optional-hint", part: "Field", state: "optional-hint", render: () => <Field label="Summary" optional description="Short note shown in lists." hint="Up to 120 characters." /> },
  { id: "field/error", part: "Field", state: "error", render: () => <Field label="Title" defaultValue="bad/name" error="Names cannot include slashes." /> },

  { id: "toggle/off", part: "Toggle", state: "off", render: () => <FormControlsSpecimen kind="toggle-off" /> },
  { id: "toggle/on", part: "Toggle", state: "on", render: () => <FormControlsSpecimen kind="toggle-on" /> },
  { id: "toggle/busy-error", part: "Toggle", state: "busy-error", render: () => <FormControlsSpecimen kind="toggle-busy" /> },
  { id: "toggle/disabled", part: "Toggle", state: "disabled", render: () => <FormControlsSpecimen kind="toggle-disabled" /> },

  { id: "radio-group/default", part: "RadioGroup", state: "default", render: () => <FormControlsSpecimen kind="radio" /> },
  { id: "radio-group/optional-error", part: "RadioGroup", state: "optional-error", render: () => <FormControlsSpecimen kind="radio-error" /> },

  { id: "picker-field/default", part: "PickerField", state: "default", render: () => <FormControlsSpecimen kind="picker" /> },
  { id: "picker-field/empty", part: "PickerField", state: "empty", render: () => <FormControlsSpecimen kind="picker-empty" /> },
  { id: "picker-field/error", part: "PickerField", state: "error", render: () => <FormControlsSpecimen kind="picker-error" /> },
  { id: "picker-field/open", part: "PickerField", state: "open", render: isolated => <FormControlsSpecimen kind="picker-open" autoOpen={isolated} /> },

  { id: "segmented-control/default", part: "SegmentedControl", state: "default", render: () => <SegmentedSpecimen /> },

  // Status
  { id: "badge/quiet", part: "Badge", state: "quiet", render: () => <Badge tone="quiet">Draft</Badge> },
  { id: "badge/strong", part: "Badge", state: "strong", render: () => <Badge tone="strong">Published</Badge> },
  { id: "badge/notice", part: "Badge", state: "notice", render: () => <Badge tone="notice">Updated</Badge> },
  { id: "badge/mono-padded", part: "Badge", state: "mono-padded", render: () => <Badge tone="quiet" mono padded>v1.2.3</Badge> },

  { id: "banner/info", part: "Banner", state: "info", render: () => <Banner tone="info">Everything is up to date.</Banner> },
  { id: "banner/info-action", part: "Banner", state: "info-action", render: () => <Banner tone="info" action={{ label: "Show", onClick: noop }}>Item moved to Archive.</Banner> },
  { id: "banner/busy", part: "Banner", state: "busy", render: () => <BannerBusySpecimen /> },
  { id: "banner/failure", part: "Banner", state: "failure", render: () => <Banner tone="failure" action={{ label: "Try again", onClick: noop }} secondAction={{ label: "Discard", danger: true, onClick: noop }}>Could not save your change.</Banner> },
  { id: "banner/one-line", part: "Banner", state: "one-line", render: () => <Banner tone="info" oneLine action={{ label: "Reload", onClick: noop }}>A newer version is ready.</Banner> },
  { id: "banner/long", part: "Banner", state: "long", render: () => <Banner tone="info" action={{ label: "Show", onClick: noop }}>{`Saved ${LONG_NAME} while waiting for other devices to catch up.`}</Banner> },

  { id: "live-banner/paused", part: "LiveBanner", state: "paused", render: isolated => <LiveBannerSpecimen isolated={isolated} /> },

  { id: "draft-bar/default", part: "DraftBar", state: "default", render: () => <DraftBar message="You have unsaved edits." action={{ label: "Discard", onClick: noop }} /> },
  { id: "draft-bar/disabled", part: "DraftBar", state: "disabled", render: () => <DraftBar message="Saving draft…" action={{ label: "Discard", disabled: true, onClick: noop }} /> },

  { id: "empty/default", part: "Empty", state: "default", render: () => <Empty>This folder is empty.</Empty> },
  { id: "empty-view/default", part: "EmptyView", state: "default", render: () => <EmptyView title="No notes yet" sign="atoms" action={{ label: "New folder", onClick: noop }}>Create a folder to get started.</EmptyView> },
  {
    id: "empty-view/signs",
    part: "EmptyView",
    state: "signs",
   
    render: () => (
      <div class="parts-row">
        <EmptyView title="Folder" sign="folder" />
        <EmptyView title="Sites" sign="sites" />
        <EmptyView title="Waiting" sign="waiting" />
        <EmptyView title="Activity" sign="activity" />
        <EmptyView title="Vault" sign="vault" />
      </div>
    ),
  },

  { id: "waiting/immediate", part: "Waiting", state: "immediate", render: () => <Waiting immediate label="Loading items" /> },

  {
    id: "undo-toast/default",
    part: "UndoToast",
    state: "default",
   
    render: () => (
      <div class="parts-static-foot">
        <UndoToast text="Moved Garden plan to Bin" spoken="Moved Garden plan to Bin. Press Undo to restore." onAction={noop} />
      </div>
    ),
  },
  {
    id: "undo-toast/phone",
    part: "UndoToast",
    state: "phone",
   
    render: () => (
      <div class="parts-static-foot">
        <UndoToast phone text="Moved Garden plan to Bin" spoken="Moved Garden plan to Bin. Press Undo to restore." onAction={noop} />
      </div>
    ),
  },
  {
    id: "undo-toast/long",
    part: "UndoToast",
    state: "long",
   
    render: () => (
      <div class="parts-static-foot">
        <UndoToast text={`Moved ${LONG_NAME} to Bin`} spoken={`Moved ${LONG_NAME} to Bin. Press Undo to restore.`} onAction={noop} />
      </div>
    ),
  },

  {
    id: "selection-bar/desktop",
    part: "SelectionBar",
    state: "desktop",
   
    render: () => (
      <div class="parts-static-foot">
        <SelectionBar count={3} actions={[{ id: "move", label: "Move", onSelect: noop }, { id: "bin", label: "Move to Bin", danger: true, onSelect: noop }]} onCancel={noop} />
      </div>
    ),
  },
  {
    id: "selection-bar/phone",
    part: "SelectionBar",
    state: "phone",
   
    render: () => (
      <div class="parts-static-foot">
        <SelectionBar count={2} phone actions={[{ id: "move", label: "Move", onSelect: noop }, { id: "bin", label: "Move to Bin", danger: true, onSelect: noop }]} />
      </div>
    ),
  },

  {
    id: "foot/stacked",
    part: "Foot",
    state: "stacked",
   
    render: () => (
      <div class="parts-static-foot">
        <Foot hasBar>
          <UndoToast text="Moved 2 items to Bin" onAction={noop} />
          <SelectionBar count={2} actions={[{ id: "move", label: "Move", onSelect: noop }, { id: "bin", label: "Move to Bin", danger: true, onSelect: noop }]} onCancel={noop} />
        </Foot>
      </div>
    ),
  },
  {
    id: "foot/phone",
    part: "Foot",
    state: "phone",
   
    render: () => (
      <div class="parts-static-foot">
        <Foot phone hasBar>
          <UndoToast phone text="Moved 2 items to Bin" onAction={noop} />
          <SelectionBar count={2} phone actions={[{ id: "move", label: "Move", onSelect: noop }, { id: "bin", label: "Move to Bin", danger: true, onSelect: noop }]} />
        </Foot>
      </div>
    ),
  },
  {
    id: "foot/long",
    part: "Foot",
    state: "long",
   
    render: () => (
      <div class="parts-static-foot">
        <Foot hasBar>
          <UndoToast text={`Moved ${LONG_NAME} to Bin`} onAction={noop} />
          <SelectionBar count={2} actions={[{ id: "move", label: "Move", onSelect: noop }, { id: "bin", label: "Move to Bin", danger: true, onSelect: noop }]} onCancel={noop} />
        </Foot>
      </div>
    ),
  },

  { id: "hint/shown", part: "Hint", state: "shown", render: isolated => <HintSpecimen isolated={isolated} /> },

  { id: "section/default", part: "Section", state: "default", render: () => <Section id="parts-sec-1" title="Recent"><Empty>Section body.</Empty></Section> },
  { id: "section/action", part: "Section", state: "action", render: () => <Section id="parts-sec-2" title="Shared" action={{ label: "See all", onClick: noop }}><Empty>Section with action.</Empty></Section> },
  { id: "section/danger", part: "Section", state: "danger", render: () => <Section id="parts-sec-3" title="Your Bin" action={{ label: "Empty Bin", onClick: noop, danger: true }}><Empty>Section with danger action.</Empty></Section> },

  // Sheets and menus
  { id: "action-menu/desktop", part: "ActionMenu", state: "desktop", render: isolated => <ActionMenuSpecimen mode="desktop" autoOpen={isolated} withChecks /> },
  { id: "action-menu/no-checks", part: "ActionMenu", state: "no-checks", render: isolated => <ActionMenuSpecimen mode="desktop" autoOpen={isolated} withChecks={false} /> },
  { id: "action-menu/phone", part: "ActionMenu", state: "phone", render: isolated => <ActionMenuSpecimen mode="phone" autoOpen={isolated} withChecks /> },
  { id: "action-menu/long", part: "ActionMenu", state: "long", render: isolated => <ActionMenuSpecimen mode="auto" autoOpen={isolated} long /> },

  { id: "sheet/default", part: "Sheet", state: "default", render: isolated => <SheetSpecimen variant="default" autoOpen={isolated} /> },
  { id: "sheet/danger", part: "Sheet", state: "danger", render: isolated => <SheetSpecimen variant="danger" autoOpen={isolated} /> },
  { id: "sheet/field", part: "Sheet", state: "field", render: isolated => <SheetSpecimen variant="field" autoOpen={isolated} /> },
  { id: "sheet/busy", part: "Sheet", state: "busy", render: isolated => <SheetSpecimen variant="busy" autoOpen={isolated} /> },

  {
    id: "door/default",
    part: "Door",
    state: "default",
   
    render: (isolated, atPart) => (
      <div class="parts-door-box">
        <Door autoFocus={isolated || atPart ? undefined : false} title="Sign in" who="Example home" lead="Enter your credentials to continue.">
          <Command text="avioos status" />
        </Door>
      </div>
    ),
  },
  { id: "command/default", part: "Command", state: "default", render: () => <Command text="bun try/parts.ts 4282" /> },

  // Frame
  { id: "back-link/default", part: "BackLink", state: "default", render: () => <BackLink label="Who works for you" onClick={noop} /> },
  { id: "top-bar/title", part: "TopBar", state: "title", render: () => <TopBar title="Notes" /> },
  { id: "top-bar/back-actions", part: "TopBar", state: "back-actions", render: () => <TopBar title="Garden plan" back={{ label: "My Atoms", onClick: noop }} actions={<IconButton label="Info" onClick={noop}><InfoIcon /></IconButton>} /> },
  { id: "top-bar/lead-search", part: "TopBar", state: "lead-search", render: () => <TopBar title="Atoms" lead search={noop} /> },
  {
    id: "top-bar/long",
    part: "TopBar",
    state: "long",
   
    render: () => (
      <TopBar
        title={LONG_NAME}
        back={{ label: "Regional Planning Archive Folder", onClick: noop }}
        actions={<IconButton label="Info" onClick={noop}><InfoIcon /></IconButton>}
      />
    ),
  },

  { id: "tab-bar/default", part: "TabBar", state: "default", render: () => <div class="parts-frame-box"><TabBar places={SAMPLE_PLACES} /></div> },

  {
    id: "side-bar/whole",
    part: "SideBar",
    state: "whole",
   
    render: () => (
      <div class="parts-frame-box">
        <SideBar
          brand="avioos"
          search={{ label: "Search", shortcut: "⌘K", onClick: noop }}
          places={SAMPLE_PLACES}
          settings={{ current: false, dot: true, onClick: noop }}
          you={{ name: "Alex", current: false, onClick: noop }}
          rail={false}
          toggle={{ label: "Hide side bar", key: { shown: "⌃⌘S", aria: "Control+Meta+S" }, onClick: noop }}
        />
      </div>
    ),
  },
  {
    id: "side-bar/rail",
    part: "SideBar",
    state: "rail",
   
    render: () => (
      <div class="parts-frame-box">
        <SideBar
          brand="avioos"
          search={{ label: "Search", shortcut: "⌘K", onClick: noop }}
          places={SAMPLE_PLACES}
          settings={{ current: false, dot: false, onClick: noop }}
          you={{ name: "Alex", current: true, onClick: noop }}
          rail
          toggle={{ label: "Show side bar", key: { shown: "⌃⌘S", aria: "Control+Meta+S" }, onClick: noop }}
        />
        <Hint rail />
      </div>
    ),
  },

  { id: "crumbs/short", part: "Crumbs", state: "short", render: () => <div class="parts-crumbs-box"><Crumbs items={[{ key: "a", label: "Atoms", onClick: noop }, { key: "b", label: "Projects", onClick: noop }, { key: "c", label: "Garden", current: true }]} /></div> },
  { id: "crumbs/long", part: "Crumbs", state: "long", render: () => <div class="parts-narrow-box"><Crumbs items={[{ key: "1", label: "Atoms", onClick: noop }, { key: "2", label: "Department", onClick: noop }, { key: "3", label: "Planning", onClick: noop }, { key: "4", label: "Annual notes", current: true }]} /></div> },

  { id: "pane/default", part: "Pane", state: "default", render: () => <Pane id="parts-pane" label="Sample pane"><Empty>Pane contents.</Empty></Pane> },


  { id: "list-detail/default", part: "ListDetail", state: "default", render: () => <ListDetailSpecimen initialSelected="account" /> },
  { id: "list-detail/list", part: "ListDetail", state: "list", render: () => <ListDetailSpecimen initialSelected={null} /> },

  { id: "text-diff/two-hunks", part: "TextDiff", state: "two-hunks", render: () => <TextDiff before={"alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta"} after={"alpha\nBETA\ngamma\ndelta\nepsilon\nZETA\neta"} /> },
  { id: "text-diff/trailing-eol", part: "TextDiff", state: "trailing-eol", render: () => <TextDiff before={"hello\nworld"} after={"hello\nworld\n"} /> },
  { id: "text-diff/spaces-only", part: "TextDiff", state: "spaces-only", render: () => <TextDiff before={"hello world"} after={"hello\u200bworld"} /> },

  {
    id: "split/start",
    part: "Split",
    state: "start",
   
    render: () => (
      <div class="parts-split-box">
        <Split name="parts-start" side="start" own="12rem" min="8rem" restMin="10rem" label="Resize sidebar" pane={<Pane id="parts-s1" label="Sidebar"><Empty>Start pane</Empty></Pane>}>
          <Pane id="parts-s2" label="Content"><Empty>Main content</Empty></Pane>
        </Split>
      </div>
    ),
  },
  {
    id: "split/end",
    part: "Split",
    state: "end",
   
    render: () => (
      <div class="parts-split-box">
        <Split name="parts-end" side="end" own="12rem" min="8rem" restMin="10rem" label="Resize panel" pane={<Pane id="parts-e1" label="Panel"><Empty>End pane</Empty></Pane>}>
          <Pane id="parts-e2" label="Content"><Empty>Main content</Empty></Pane>
        </Split>
      </div>
    ),
  },
  {
    id: "list-split/default",
    part: "ListSplit",
    state: "default",
    render: () => (
      <div class="parts-split-box">
        <ListSplit
          controlsId="parts-list-split"
          pane={
            <Pane id="parts-list-split" label="Entries">
              <List label="Entries">
                <Row title="Quarterly budget" detail="Updated today" chevron onClick={noop} />
                <Row title="Very long quarterly operations planning checklist" detail="Chosen item" state="focus" chevron onClick={noop} />
                <Row title="Release notes" detail="Updated yesterday" chevron onClick={noop} />
              </List>
            </Pane>
          }
        >
          <Pane id="parts-list-split-detail" label="Detail">
            <Empty>Detail pane</Empty>
          </Pane>
        </ListSplit>
      </div>
    ),
  },
  { id: "split-handle/standalone", part: "SplitHandle", state: "standalone", render: () => <SplitHandleSpecimen /> },
  { id: "split-handle/stuck", part: "SplitHandle", state: "stuck", render: () => <SplitHandleSpecimen stuck /> },
  { id: "focus/active", part: "Focus", state: "active", render: () => <FocusSpecimen variant="active" /> },
  { id: "focus/no-neighbours", part: "Focus", state: "no-neighbours", render: () => <FocusSpecimen variant="no-neighbours" /> },
  { id: "focus/long-title", part: "Focus", state: "long-title", render: () => <FocusSpecimen variant="long-title" /> },
  { id: "focus/loading-neighbours", part: "Focus", state: "loading-neighbours", render: () => <FocusSpecimen variant="loading-neighbours" /> },
  { id: "focus/failed-neighbours", part: "Focus", state: "failed-neighbours", render: () => <FocusSpecimen variant="failed-neighbours" /> },
  {
    id: "focus-head/active",
    part: "FocusHead",
    state: "active",
    render: () => (
      <div class="parts-focus-box">
        <div class="focus-desk focus-on">
          <FocusHead name="Chapter 4 — Optics" onLeave={noop} />
        </div>
      </div>
    ),
  },
];

const SPECIMENS_BY_PART = new Map<string, Specimen[]>();
for (const s of SPECIMENS) {
  const list = SPECIMENS_BY_PART.get(s.part) ?? [];
  list.push(s);
  SPECIMENS_BY_PART.set(s.part, list);
}

const ORDERED_PARTS = PART_GROUPS.flatMap(g =>
  g.parts.map(part => {
    const items = SPECIMENS_BY_PART.get(part) ?? [];
    return { part, slug: slugOf(items[0]!.id), items };
  }),
);

function useHash(): string {
  const [hash, setHash] = useState(() => location.hash.replace(/^#/, ""));
  useEffect(() => {
    const onChange = () => setHash(location.hash.replace(/^#/, ""));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash;
}

function PartsApp() {
  const hash = useHash();
  const prevHashRef = useRef(hash);
  const overviewScrollRef = useRef(0);

  useLayoutEffect(() => {
    if (hash !== "") return;
    const onScroll = () => {
      if (location.hash === "" || location.hash === "#") {
        overviewScrollRef.current = window.scrollY;
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [hash]);

  useLayoutEffect(() => {
    const prev = prevHashRef.current;
    prevHashRef.current = hash;
    if (prev === "" && hash !== "") {
      window.scrollTo(0, 0);
    } else if (prev !== "" && hash === "") {
      window.scrollTo(0, overviewScrollRef.current);
    }
  }, [hash]);

  const exact = SPECIMENS.filter(s => s.id === hash);
  const byPart = exact.length === 0 && hash !== "" ? SPECIMENS.filter(s => slugOf(s.id) === hash) : [];
  const unknown = hash !== "" && exact.length === 0 && byPart.length === 0;
  const isolated = exact.length === 1;
  const atPart = byPart.length > 0;

  const focusYes = Object.values(SUPPORTS_FOCUS).filter(v => v === "yes").length;
  const focusNotYet = Object.values(SUPPORTS_FOCUS).filter(v => v === "not yet").length;

  return (
    <div class="parts-root">
      <header class="parts-head">
        <h1 class="parts-title">{hash ? `#${hash}` : "UI parts"}</h1>
        {hash ? (
          <a class="parts-back" href="#">
            All parts
          </a>
        ) : (
          <p class="parts-focus-summary" data-supports-focus-summary="">
            Supports Focus: {focusYes} yes · {focusNotYet} not yet
          </p>
        )}
      </header>
      {!hash ? (
        <nav class="parts-nav" aria-label="Part jump list">
          {PART_GROUPS.map(group => (
            <div key={group.label} class="parts-group-nav">
              <span class="parts-group-label">{group.label}</span>
              {group.parts.map(part => {
                const entry = ORDERED_PARTS.find(p => p.part === part)!;
                return (
                  <a key={part} class="parts-nav-link" href={`#${entry.slug}`}>
                    {part}
                  </a>
                );
              })}
            </div>
          ))}
        </nav>
      ) : null}
      <main class="parts-stage">
        {unknown ? (
          <div class="parts-missing">
            <p>No such part.</p>
          </div>
        ) : hash === "" ? (
          ORDERED_PARTS.map(entry => (
            <article key={entry.part} id={entry.slug} class="parts-card" data-part-card={entry.part} data-supports-focus={SUPPORTS_FOCUS[entry.part]}>
              <header class="parts-card-head">
                <h2 class="parts-card-title">
                  <a href={`#${entry.slug}`}>{entry.part}</a>
                </h2>
              </header>
              <div class="parts-card-states">
                {entry.items.map(s => (
                  <section key={s.id} id={s.id} class="parts-block" data-part={s.part} data-state={s.state} data-supports-focus={SUPPORTS_FOCUS[s.part]}>
                    <div class="parts-block-head">
                      <a class="parts-block-link" data-state-link="" href={`#${s.id}`}>
                        {s.state}
                      </a>
                    </div>
                    {s.render(false, false)}
                  </section>
                ))}
              </div>
            </article>
          ))
        ) : (
          (isolated ? exact : byPart).map(s => (
            <section key={s.id} id={s.id} class="parts-block" data-part={s.part} data-state={s.state} data-supports-focus={SUPPORTS_FOCUS[s.part]}>
              <div class="parts-block-head">
                <a class="parts-block-link" data-state-link="" href={`#${s.id}`}>
                  {s.part} / {s.state}
                </a>
                <span class="parts-block-meta">#{s.id}</span>
              </div>
              {s.render(isolated, atPart)}
            </section>
          ))
        )}
      </main>
    </div>
  );
}

render(<PartsApp />, document.getElementById("parts")!);
