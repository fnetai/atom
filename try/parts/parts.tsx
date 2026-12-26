// Plain gallery rendering every visual UI part in `src/shell/ui/` in all its states.
// Each state has its own hash address (`#badge/quiet`, `#action-menu/desktop`, etc.).

import { render, type ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { livePaused } from "../../src/shell/live";
import { ActionMenu, MoreButton } from "../../src/shell/ui/action-menu";
import { Badge } from "../../src/shell/ui/badge";
import {
  ActivityIcon,
  AgentIcon,
  AlertIcon,
  AtomsIcon,
  Avatar,
  Banner,
  Button,
  CheckIcon,
  Chevron,
  DocumentIcon,
  FolderIcon,
  Hint,
  HomeIcon,
  IconButton,
  InfoIcon,
  List,
  LiveBanner,
  Pane,
  PersonIcon,
  Row,
  SearchIcon,
  Section,
  SettingsIcon,
  SideBar,
  SideBarIcon,
  SitesIcon,
  TabBar,
  TopBar,
  VaultIcon,
  Waiting,
  WaitingIcon,
} from "../../src/shell/ui/components";
import { Crumbs } from "../../src/shell/ui/crumbs";
import { DetailPane } from "../../src/shell/ui/detail-pane";
import { Command, Door } from "../../src/shell/ui/door";
import { DraftBar } from "../../src/shell/ui/draft-bar";
import { Empty, EmptyView } from "../../src/shell/ui/empty-view";
import { Field } from "../../src/shell/ui/field";
import { CheckIcon as FormCheckIcon, PickerField, RadioGroup, Toggle } from "../../src/shell/ui/form-controls";
import {
  AppIcon,
  AtomKindIcon,
  BellIcon,
  BinIcon,
  ChevronDownIcon,
  ChevronUpIcon,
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
  UpdateIcon,
} from "../../src/shell/ui/icons";
import { KeyValue } from "../../src/shell/ui/key-value";
import { ListDetail } from "../../src/shell/ui/list-detail";
import { SegmentedControl } from "../../src/shell/ui/segmented";
import { SelectionBar } from "../../src/shell/ui/selection-bar";
import { Sheet } from "../../src/shell/ui/sheet";
import { Split, SplitHandle } from "../../src/shell/ui/split";
import { Foot, UndoToast } from "../../src/shell/ui/undo-toast";
import { VirtualList } from "../../src/shell/ui/virtual-list";

type FocusAnswer = "yes" | "not yet" | "does not apply";

interface Specimen {
  id: string;
  part: string;
  state: string;
  /** Required: answers whether keyboard focus restoration and visibility have been verified for this part. */
  focus: FocusAnswer;
  render: (isolated: boolean) => ComponentChildren;
}

const noop = () => {};

function LiveBannerSpecimen() {
  useEffect(() => {
    const prev = livePaused.value;
    livePaused.value = true;
    return () => {
      livePaused.value = prev;
    };
  }, []);
  return <LiveBanner />;
}

function ActionMenuSpecimen({ mode, autoOpen, withChecks = true }: { mode: "desktop" | "phone"; autoOpen: boolean; withChecks?: boolean }) {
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

  const mainItems = withChecks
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
        <Button
          buttonRef={triggerRef}
          kind="plain"
          expanded={open}
          onClick={() => setOpen(v => !v)}
        >
          {mode === "phone" ? "Open phone menu" : withChecks ? "Open menu" : "Open plain menu"}
        </Button>
        <p class="parts-menu-log" data-menu-log="" data-menu-count={String(count)}>
          Last action: {log} ({count})
        </p>
      </div>
      {open ? (
        <ActionMenu
          label="Item actions"
          anchor={mode === "phone" ? "phone" : triggerRef.current ? { el: triggerRef.current } : { x: 24, y: 24 }}
          phoneHeader={{ icon: <DocumentIcon />, title: "Quarterly notes.md", subtitle: "Markdown document" }}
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

function SheetSpecimen({ danger, autoOpen }: { danger: boolean; autoOpen: boolean }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (autoOpen) setOpen(true);
  }, [autoOpen]);
  return (
    <div class="parts-row">
      <Button kind={danger ? "danger" : "plain"} onClick={() => setOpen(true)}>
        {danger ? "Open danger sheet" : "Open sheet"}
      </Button>
      {open ? (
        <Sheet
          title={danger ? "Move item to Bin?" : "Rename folder"}
          under="My Atoms"
          cancel="Cancel"
          primary={{
            label: danger ? "Move to Bin" : "Save",
            danger,
            onClick: () => setOpen(false),
          }}
          onClose={() => setOpen(false)}
        >
          <p>{danger ? "It stays in Bin for 30 days before permanent removal." : "Choose a new name for this folder."}</p>
        </Sheet>
      ) : null}
    </div>
  );
}

function SplitHandleSpecimen() {
  const containerRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  return (
    <div class="parts-split-box" ref={containerRef}>
      <div ref={paneRef} class="split-pane" style={{ "--split-min": "8rem", "--split-own": "12rem", "--split-rest-min": "10rem" }}>
        <Pane id="parts-split-a" label="Leading pane">
          <Empty>Leading pane</Empty>
        </Pane>
      </div>
      <SplitHandle
        name="parts-standalone"
        side="start"
        own="12rem"
        min="8rem"
        restMin="10rem"
        label="Resize leading pane"
        paneRef={paneRef}
        containerRef={containerRef}
      />
      <div class="split-rest">
        <Pane id="parts-split-b" label="Trailing pane">
          <Empty>Trailing pane</Empty>
        </Pane>
      </div>
    </div>
  );
}

function SegmentedSpecimen() {
  const [val, setVal] = useState<"runs" | "triggers" | "processes">("runs");
  return (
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
  );
}

function FormControlsSpecimen({ kind }: { kind: "toggle-off" | "toggle-on" | "toggle-busy" | "radio" | "radio-error" | "picker" }) {
  const [on, setOn] = useState(kind === "toggle-on");
  const [choice, setChoice] = useState<string | undefined>("weekly");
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
    return (
      <Toggle
        id="parts-toggle-busy"
        label="Sync notifications"
        checked={true}
        busy
        error="Could not reach the server."
        onChange={noop}
      />
    );
  }
  if (kind === "radio") {
    return (
      <RadioGroup
        id="parts-radio-default"
        name="parts-radio-default"
        label="Schedule"
        options={options.slice(0, 3)}
        value={choice}
        onChange={setChoice}
      />
    );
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
    <PickerField
      id="parts-picker"
      label="Cadence"
      sheetTitle="Choose cadence"
      description="Pick how often summaries arrive."
      options={options}
      value={choice}
      onChange={setChoice}
    />
  );
}

function ListDetailSpecimen() {
  const [selected, setSelected] = useState<"account" | "sessions">("account");
  return (
    <div class="parts-frame-box">
      <ListDetail
        placeId="parts-ld"
        placeTitle="Settings"
        selectedId={selected}
        onSelect={id => setSelected(id)}
        onBackToList={noop}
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

const SAMPLE_ITEMS = Array.from({ length: 24 }, (_, i) => ({ id: `row-${i}`, title: `Sample item ${String(i + 1).padStart(2, "0")}` }));

const SAMPLE_PLACES = [
  { id: "home", label: "Home", current: true, icon: <HomeIcon />, onClick: noop },
  { id: "waiting", label: "Waiting", badge: "2", ariaLabel: "Waiting, 2", current: false, icon: <WaitingIcon />, onClick: noop },
  { id: "atoms", label: "Atoms", current: false, icon: <AtomsIcon />, onClick: noop },
  { id: "sites", label: "Sites", current: false, icon: <SitesIcon />, onClick: noop },
  { id: "activity", label: "Activity", current: false, icon: <ActivityIcon />, onClick: noop },
];

const SPECIMENS: readonly Specimen[] = [
  { id: "button/primary", part: "Button", state: "primary", focus: "not yet", render: () => <Button kind="primary" onClick={noop}>Save changes</Button> },
  { id: "button/plain", part: "Button", state: "plain", focus: "not yet", render: () => <Button kind="plain" onClick={noop}>Cancel</Button> },
  { id: "button/quiet", part: "Button", state: "quiet", focus: "not yet", render: () => <Button kind="quiet" onClick={noop}>Learn more</Button> },
  { id: "button/danger", part: "Button", state: "danger", focus: "not yet", render: () => <Button kind="danger" onClick={noop}>Move to Bin</Button> },
  { id: "button/disabled", part: "Button", state: "disabled", focus: "does not apply", render: () => <Button kind="primary" disabled onClick={noop}>Unavailable</Button> },
  { id: "button/busy", part: "Button", state: "busy", focus: "not yet", render: () => <Button kind="primary" busy onClick={noop}>Saving</Button> },

  { id: "icon-button/default", part: "IconButton", state: "default", focus: "not yet", render: () => <IconButton label="Search" onClick={noop}><SearchIcon /></IconButton> },

  { id: "top-bar/title", part: "TopBar", state: "title", focus: "not yet", render: () => <TopBar title="Notes" /> },
  { id: "top-bar/back-actions", part: "TopBar", state: "back-actions", focus: "not yet", render: () => <TopBar title="Garden plan" back={{ label: "My Atoms", onClick: noop }} actions={<IconButton label="Info" onClick={noop}><InfoIcon /></IconButton>} /> },
  { id: "top-bar/lead-search", part: "TopBar", state: "lead-search", focus: "not yet", render: () => <TopBar title="Atoms" lead search={noop} /> },

  { id: "tab-bar/default", part: "TabBar", state: "default", focus: "not yet", render: () => <div class="parts-frame-box"><TabBar places={SAMPLE_PLACES} /></div> },

  {
    id: "side-bar/whole",
    part: "SideBar",
    state: "whole",
    focus: "not yet",
    render: () => (
      <div class="parts-frame-box">
        <SideBar
          brand="avioos"
          search={{ label: "Search", shortcut: "⌘K", onClick: noop }}
          places={SAMPLE_PLACES}
          settings={{ current: false, dot: true, onClick: noop }}
          you={{ name: "Alex", current: false, onClick: noop }}
          foot={<span>Alex</span>}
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
    focus: "not yet",
    render: () => (
      <div class="parts-frame-box">
        <SideBar
          brand="avioos"
          search={{ label: "Search", shortcut: "⌘K", onClick: noop }}
          places={SAMPLE_PLACES}
          settings={{ current: false, dot: false, onClick: noop }}
          you={{ name: "Alex", current: true, onClick: noop }}
          foot={null}
          rail
          toggle={{ label: "Show side bar", key: { shown: "⌃⌘S", aria: "Control+Meta+S" }, onClick: noop }}
        />
        <Hint rail />
      </div>
    ),
  },
  { id: "hint/default", part: "Hint", state: "default", focus: "does not apply", render: () => <div class="parts-row"><Hint rail={false} /><span class="parts-block-meta">Focus or hover a rail control to display Hint.</span></div> },

  { id: "pane/default", part: "Pane", state: "default", focus: "not yet", render: () => <Pane id="parts-pane" label="Sample pane"><Empty>Pane contents.</Empty></Pane> },
  {
    id: "list/default",
    part: "List",
    state: "default",
    focus: "does not apply",
    render: () => (
      <div class="parts-list-box">
        <List label="Sample list">
          <Row title="First item" detail="Updated today" kind="document" chevron onClick={noop} />
          <Row title="Second folder" detail="Folder" kind="folder" chevron onClick={noop} />
        </List>
      </div>
    ),
  },
  {
    id: "list/inset",
    part: "List",
    state: "inset",
    focus: "does not apply",
    render: () => (
      <div class="parts-list-box">
        <List label="Inset list" inset>
          <Row title="Checked choice" checked onClick={noop} />
          <Row title="Waiting item" waiting onClick={noop} />
        </List>
      </div>
    ),
  },
  {
    id: "row/states",
    part: "Row",
    state: "states",
    focus: "not yet",
    render: () => (
      <div class="parts-list-box">
        <List label="Row states">
          <Row title="Normal document" detail="Markdown" kind="document" chevron onClick={noop} />
          <Row title="Selected row" state="on" kind="folder" chevron onClick={noop} />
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
  { id: "waiting/immediate", part: "Waiting", state: "immediate", focus: "does not apply", render: () => <Waiting immediate label="Loading items" /> },
  { id: "section/default", part: "Section", state: "default", focus: "does not apply", render: () => <Section id="parts-sec-1" title="Recent"><Empty>Section body.</Empty></Section> },
  { id: "section/action", part: "Section", state: "action", focus: "not yet", render: () => <Section id="parts-sec-2" title="Shared" action={{ label: "See all", onClick: noop }}><Empty>Section with action.</Empty></Section> },
  { id: "banner/info", part: "Banner", state: "info", focus: "does not apply", render: () => <Banner tone="info">Everything is up to date.</Banner> },
  { id: "banner/info-action", part: "Banner", state: "info-action", focus: "not yet", render: () => <Banner tone="info" action={{ label: "Show", onClick: noop }}>Item moved to Archive.</Banner> },
  { id: "banner/failure", part: "Banner", state: "failure", focus: "not yet", render: () => <Banner tone="failure" action={{ label: "Try again", onClick: noop }} secondAction={{ label: "Discard", danger: true, onClick: noop }}>Could not save your change.</Banner> },
  { id: "banner/one-line", part: "Banner", state: "one-line", focus: "not yet", render: () => <Banner tone="info" oneLine action={{ label: "Reload", onClick: noop }}>A newer version is ready.</Banner> },
  { id: "live-banner/paused", part: "LiveBanner", state: "paused", focus: "not yet", render: () => <LiveBannerSpecimen /> },
  { id: "avatar/default", part: "Avatar", state: "default", focus: "does not apply", render: () => <div class="parts-row"><Avatar name="Alex Rivera" /><Avatar name="Sam" /><Avatar name={undefined} /></div> },
  { id: "avatar/compact", part: "Avatar", state: "compact", focus: "does not apply", render: () => <Avatar name="Alex Rivera" compact /> },
  { id: "chevron/default", part: "Chevron", state: "default", focus: "does not apply", render: () => <div class="parts-row"><Chevron /><Chevron left /></div> },

  { id: "action-menu/desktop", part: "ActionMenu", state: "desktop", focus: "not yet", render: isolated => <ActionMenuSpecimen mode="desktop" autoOpen={isolated} withChecks /> },
  { id: "action-menu/no-checks", part: "ActionMenu", state: "no-checks", focus: "not yet", render: isolated => <ActionMenuSpecimen mode="desktop" autoOpen={isolated} withChecks={false} /> },
  { id: "action-menu/phone", part: "ActionMenu", state: "phone", focus: "not yet", render: isolated => <ActionMenuSpecimen mode="phone" autoOpen={isolated} withChecks /> },
  {
    id: "more-button/variants",
    part: "MoreButton",
    state: "variants",
    focus: "not yet",
    render: () => (
      <div class="parts-row">
        <MoreButton label="Row actions" variant="row" onClick={noop} />
        <MoreButton label="Phone actions" variant="phone" onClick={noop} />
        <MoreButton label="Bin actions" variant="bin" onClick={noop} />
        <MoreButton label="Disabled bin actions" variant="bin" disabled onClick={noop} />
      </div>
    ),
  },

  { id: "badge/quiet", part: "Badge", state: "quiet", focus: "does not apply", render: () => <Badge tone="quiet">Draft</Badge> },
  { id: "badge/strong", part: "Badge", state: "strong", focus: "does not apply", render: () => <Badge tone="strong">Published</Badge> },
  { id: "badge/notice", part: "Badge", state: "notice", focus: "does not apply", render: () => <Badge tone="notice">Updated</Badge> },
  { id: "badge/notice-accent", part: "Badge", state: "notice-accent", focus: "does not apply", render: () => <Badge tone="notice-accent">Pending</Badge> },
  { id: "badge/mono-padded", part: "Badge", state: "mono-padded", focus: "does not apply", render: () => <Badge tone="quiet" mono padded>v1.2.3</Badge> },

  { id: "crumbs/short", part: "Crumbs", state: "short", focus: "not yet", render: () => <Crumbs items={[{ key: "a", label: "Atoms", onClick: noop }, { key: "b", label: "Projects", onClick: noop }, { key: "c", label: "Garden", current: true }]} /> },
  { id: "crumbs/long", part: "Crumbs", state: "long", focus: "not yet", render: () => <div class="parts-narrow-box"><Crumbs items={[{ key: "1", label: "Atoms", onClick: noop }, { key: "2", label: "Department", onClick: noop }, { key: "3", label: "Planning", onClick: noop }, { key: "4", label: "Annual notes", current: true }]} /></div> },

  { id: "detail-pane/split", part: "DetailPane", state: "split", focus: "does not apply", render: () => <DetailPane split id="parts-dp-split" label="Split detail"><Empty>Inline detail inside split.</Empty></DetailPane> },
  { id: "detail-pane/single", part: "DetailPane", state: "single", focus: "not yet", render: () => <DetailPane split={false} id="parts-dp-single" label="Single detail"><Empty>Standalone pane detail.</Empty></DetailPane> },

  { id: "door/default", part: "Door", state: "default", focus: "not yet", render: () => <div class="parts-door-box"><Door title="Sign in" who="Example home" lead="Enter your credentials to continue."><Command text="avioos status" /></Door></div> },
  { id: "command/default", part: "Command", state: "default", focus: "not yet", render: () => <Command text="bun try/parts.ts 4282" /> },

  { id: "draft-bar/default", part: "DraftBar", state: "default", focus: "not yet", render: () => <DraftBar message="You have unsaved edits." action={{ label: "Discard", onClick: noop }} /> },
  { id: "draft-bar/disabled", part: "DraftBar", state: "disabled", focus: "does not apply", render: () => <DraftBar message="Saving draft…" action={{ label: "Discard", disabled: true, onClick: noop }} /> },

  { id: "empty/default", part: "Empty", state: "default", focus: "does not apply", render: () => <Empty>This folder is empty.</Empty> },
  { id: "empty-view/default", part: "EmptyView", state: "default", focus: "not yet", render: () => <EmptyView title="No notes yet" sign="atoms" action={{ label: "New folder", onClick: noop }}>Create a folder to get started.</EmptyView> },
  {
    id: "empty-view/signs",
    part: "EmptyView",
    state: "signs",
    focus: "does not apply",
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

  { id: "field/default", part: "Field", state: "default", focus: "not yet", render: () => <Field label="Folder name" placeholder="Quarterly notes" /> },
  { id: "field/optional-hint", part: "Field", state: "optional-hint", focus: "not yet", render: () => <Field label="Summary" optional description="Short note shown in lists." hint="Up to 120 characters." /> },
  { id: "field/error", part: "Field", state: "error", focus: "not yet", render: () => <Field label="Title" defaultValue="bad/name" error="Names cannot include slashes." /> },

  { id: "toggle/off", part: "Toggle", state: "off", focus: "not yet", render: () => <FormControlsSpecimen kind="toggle-off" /> },
  { id: "toggle/on", part: "Toggle", state: "on", focus: "not yet", render: () => <FormControlsSpecimen kind="toggle-on" /> },
  { id: "toggle/busy-error", part: "Toggle", state: "busy-error", focus: "not yet", render: () => <FormControlsSpecimen kind="toggle-busy" /> },
  { id: "radio-group/default", part: "RadioGroup", state: "default", focus: "not yet", render: () => <FormControlsSpecimen kind="radio" /> },
  { id: "radio-group/optional-error", part: "RadioGroup", state: "optional-error", focus: "not yet", render: () => <FormControlsSpecimen kind="radio-error" /> },
  { id: "picker-field/default", part: "PickerField", state: "default", focus: "not yet", render: () => <FormControlsSpecimen kind="picker" /> },

  {
    id: "icons/all",
    part: "Icons",
    state: "all",
    focus: "does not apply",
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
        <span class="parts-icon-cell"><FormCheckIcon />FormCheckIcon</span>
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

  {
    id: "key-value/rows-wide",
    part: "KeyValue",
    state: "rows-wide",
    focus: "does not apply",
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
    focus: "does not apply",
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
    focus: "does not apply",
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

  { id: "list-detail/default", part: "ListDetail", state: "default", focus: "not yet", render: () => <ListDetailSpecimen /> },
  { id: "segmented-control/default", part: "SegmentedControl", state: "default", focus: "not yet", render: () => <SegmentedSpecimen /> },

  {
    id: "selection-bar/desktop",
    part: "SelectionBar",
    state: "desktop",
    focus: "not yet",
    render: () => (
      <div class="parts-static-foot">
        <SelectionBar count={3} actions={[{ id: "move", label: "Move", onSelect: noop }, { id: "bin", label: "Delete", danger: true, onSelect: noop }]} onCancel={noop} />
      </div>
    ),
  },
  {
    id: "selection-bar/phone",
    part: "SelectionBar",
    state: "phone",
    focus: "not yet",
    render: () => (
      <div class="parts-static-foot">
        <SelectionBar count={2} phone actions={[{ id: "move", label: "Move", onSelect: noop }, { id: "bin", label: "Delete", danger: true, onSelect: noop }]} onCancel={noop} />
      </div>
    ),
  },

  { id: "sheet/default", part: "Sheet", state: "default", focus: "not yet", render: isolated => <SheetSpecimen danger={false} autoOpen={isolated} /> },
  { id: "sheet/danger", part: "Sheet", state: "danger", focus: "not yet", render: isolated => <SheetSpecimen danger autoOpen={isolated} /> },

  {
    id: "split/start",
    part: "Split",
    state: "start",
    focus: "not yet",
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
    focus: "not yet",
    render: () => (
      <div class="parts-split-box">
        <Split name="parts-end" side="end" own="12rem" min="8rem" restMin="10rem" label="Resize panel" pane={<Pane id="parts-e1" label="Panel"><Empty>End pane</Empty></Pane>}>
          <Pane id="parts-e2" label="Content"><Empty>Main content</Empty></Pane>
        </Split>
      </div>
    ),
  },
  { id: "split-handle/standalone", part: "SplitHandle", state: "standalone", focus: "not yet", render: () => <SplitHandleSpecimen /> },

  {
    id: "foot/stacked",
    part: "Foot",
    state: "stacked",
    focus: "does not apply",
    render: () => (
      <div class="parts-static-foot">
        <Foot hasBar>
          <UndoToast text="Moved 2 items to Bin" onAction={noop} />
          <SelectionBar count={2} actions={[{ id: "move", label: "Move", onSelect: noop }]} onCancel={noop} />
        </Foot>
      </div>
    ),
  },
  {
    id: "undo-toast/default",
    part: "UndoToast",
    state: "default",
    focus: "not yet",
    render: () => (
      <div class="parts-static-foot">
        <UndoToast text="Moved Garden plan to Bin" spoken="Moved Garden plan to Bin. Press Undo to restore." onAction={noop} />
      </div>
    ),
  },

  {
    id: "virtual-list/default",
    part: "VirtualList",
    state: "default",
    focus: "not yet",
    render: () => {
      const boxRef = useRef<HTMLDivElement>(null);
      return (
        <div class="parts-vlist-box" ref={boxRef}>
          <VirtualList
            items={SAMPLE_ITEMS}
            keyOf={item => item.id}
            rowHeight={56}
            role="list"
            ariaLabel="Sample virtual list"
            scrollContainerRef={boxRef}
            renderRow={item => <div class="parts-vlist-row">{item.title}</div>}
          />
        </div>
      );
    },
  },
];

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
  const exact = SPECIMENS.filter(s => s.id === hash);
  const byPart = exact.length === 0 && hash !== "" ? SPECIMENS.filter(s => s.id.startsWith(`${hash}/`)) : [];
  const shown = exact.length > 0 ? exact : byPart.length > 0 ? byPart : SPECIMENS;
  const isolated = exact.length === 1;

  return (
    <div class="parts-root">
      <header class="parts-head">
        <h1 class="parts-title">{hash ? `#${hash}` : "UI parts"}</h1>
        {hash ? (
          <a class="parts-back" href="#">
            All parts
          </a>
        ) : null}
      </header>
      {!hash ? (
        <nav class="parts-nav" aria-label="Part jump list">
          {SPECIMENS.map(s => (
            <a key={s.id} class="parts-nav-link" href={`#${s.id}`}>
              {s.id}
            </a>
          ))}
        </nav>
      ) : null}
      <main class="parts-stage">
        {shown.map(s => (
          <section key={s.id} id={s.id} class="parts-block" data-part={s.part} data-state={s.state} data-focus={s.focus}>
            <div class="parts-block-head">
              <a class="parts-block-link" href={`#${s.id}`}>
                {s.part} / {s.state}
              </a>
              <span class="parts-block-meta">#{s.id} · Focus: {s.focus}</span>
            </div>
            {s.render(isolated)}
          </section>
        ))}
      </main>
    </div>
  );
}

render(<PartsApp />, document.getElementById("parts")!);
