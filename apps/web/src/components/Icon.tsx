import type { LucideIcon } from "lucide-react";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Bell,
  BookOpen,
  Brain,
  Bus,
  Car,
  ChartNoAxesColumnIncreasing,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code,
  Copy,
  CornerDownRight,
  Database,
  Download,
  Ellipsis,
  Eye,
  File,
  FileSpreadsheet,
  FileText,
  Flag,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  GripVertical,
  HardDrive,
  History,
  Hotel,
  Image as ImageIcon,
  Info,
  Keyboard,
  KeyRound,
  Layers,
  LayoutGrid,
  LibraryBig,
  List,
  ListFilter,
  Lock,
  LogOut,
  MapPin,
  Maximize2,
  Menu,
  MessageSquare,
  Mic,
  Minimize2,
  Minus,
  MonitorSmartphone,
  MousePointer2,
  PanelLeft,
  Pencil,
  Pin,
  Plane,
  Plug,
  Plus,
  Presentation,
  Puzzle,
  Reply,
  RotateCw,
  Search,
  Settings,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  SquareTerminal,
  TrainFront,
  Trash2,
  TriangleAlert,
  Undo2,
  Upload,
  Users,
  Utensils,
  Wrench,
  X,
  Zap,
} from "lucide-react";

// Every icon the app draws, by the name call sites use. Lucide line icons on a 24px grid, stroked with currentColor.
const ICONS = {
  usage: ChartNoAxesColumnIncreasing,
  file: File,
  spreadsheet: FileSpreadsheet,
  presentation: Presentation,
  folder: Folder,
  folderOpen: FolderOpen,

  terminal: SquareTerminal,
  compose: SquarePen,
  back: ChevronLeft,
  send: ArrowUp,
  stop: Square,
  copy: Copy,
  code: Code,
  check: Check,
  down: ArrowDown,
  up: ArrowUp,
  grip: GripVertical,
  more: Ellipsis,
  logout: LogOut,
  alert: TriangleAlert,
  menu: Menu,
  branch: GitBranch,
  trash: Trash2,
  sessions: Layers,
  external: ArrowUpRight,
  chevron: ChevronDown,
  close: X,
  square: Square,
  spawned: CornerDownRight,
  shield: Shield,
  lock: Lock,
  key: KeyRound,
  globe: Globe,
  forward: ChevronRight,
  reload: RotateCw,
  keyboard: Keyboard,
  pointer: MousePointer2,
  clock: Clock,
  history: History,
  sidebar: PanelLeft,
  expand: Maximize2,
  collapse: Minimize2,
  chat: MessageSquare,
  mic: Mic,
  minus: Minus,
  upload: Upload,
  download: Download,
  memory: Database,
  brain: Brain,
  puzzle: Puzzle,
  library: LibraryBig,
  grid: LayoutGrid,
  list: List,
  knowledge: BookOpen,
  spaces: LayoutGrid,
  page: FileText,
  mapPin: MapPin,
  undo: Undo2,
  plus: Plus,
  edit: Pencil,
  search: Search,
  sparkle: Sparkles,
  flight: Plane,
  train: TrainFront,
  bus: Bus,
  car: Car,
  hotel: Hotel,
  meal: Utensils,
  activity: Flag,
  meeting: Users,
  pin: Pin,
  eye: Eye,
  wrench: Wrench,
  sliders: SlidersHorizontal,
  filter: ListFilter,
  bell: Bell,
  settings: Settings,
  image: ImageIcon,
  info: Info,
  archive: Archive,
  disk: HardDrive,
  plug: Plug,
  reply: Reply,
  device: MonitorSmartphone,
  zap: Zap,
} satisfies Record<string, LucideIcon>;

export type IconName = keyof typeof ICONS;

export type IconSize = "xs" | "sm" | "md" | "lg";

const ICON_SIZES: Record<IconSize, number> = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
};

export function Icon({
  name,
  size = "md",
  className,
  "data-icon": dataIcon,
}: {
  name: IconName;
  size?: IconSize;
  className?: string;
  "data-icon"?: "inline-start" | "inline-end";
}) {
  const Glyph = ICONS[name];
  const px = ICON_SIZES[size];
  // Stop is a solid square, drawn smaller than a full-size glyph so it sits level with the send arrow.
  if (name === "stop")
    return (
      <Glyph
        size={Math.round(px * 0.65)}
        strokeWidth={2}
        fill="currentColor"
        aria-hidden="true"
        data-icon={dataIcon}
        className={className ? `icon ${className}` : "icon"}
      />
    );
  return (
    <Glyph
      size={px}
      strokeWidth={1.9}
      aria-hidden="true"
      data-icon={dataIcon}
      className={className ? `icon ${className}` : "icon"}
    />
  );
}
