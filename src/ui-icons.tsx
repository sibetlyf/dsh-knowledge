/**
 * Icon vocabulary for the library UI.
 *
 * One place to change stroke width and size so the navigation, menus and the
 * task panel stay visually consistent. Icons come from lucide (MIT), the same
 * outline set most modern agent interfaces use.
 */
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Clock,
  Cloud,
  Copy,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Loader2,
  Paperclip,
  PenLine,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
  type LucideIcon,
} from 'lucide-react'
import type { ReactElement } from 'react'

export interface IconProps {
  size?: number
  strokeWidth?: number
  className?: string
  'aria-hidden'?: boolean
}

const SIZE = 15
const STROKE = 1.75

function wrap(Component: LucideIcon): (props?: IconProps) => ReactElement {
  return function Glyph(props: IconProps = {}): ReactElement {
    return <Component size={props.size ?? SIZE} strokeWidth={props.strokeWidth ?? STROKE} className={props.className} aria-hidden={props['aria-hidden'] ?? true} />
  }
}

export const Icon = {
  add: wrap(Plus),
  search: wrap(Search),
  settings: wrap(Settings),
  clock: wrap(Clock),
  database: wrap(FolderOpen),
  folder: wrap(Folder),
  file: wrap(FileText),
  globe: wrap(Globe),
  upload: wrap(Upload),
  cloud: wrap(Cloud),
  copy: wrap(Copy),
  trash: wrap(Trash2),
  close: wrap(X),
  check: wrap(Check),
  checkCircle: wrap(CircleCheck),
  shield: wrap(ShieldCheck),
  sparkles: wrap(Sparkles),
  pen: wrap(PenLine),
  refresh: wrap(RefreshCw),
  spinner: wrap(Loader2),
  chevronDown: wrap(ChevronDown),
  chevronRight: wrap(ChevronRight),
  send: wrap(ArrowUp),
  attach: wrap(Paperclip),
}
