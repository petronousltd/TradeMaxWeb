// Detached Trading Journal window (journal.html): only the journal, sharing the main window's journal store
// (IndexedDB "trademax-journal") and settings; auto-fill and chart snapshots come from the main window over a
// BroadcastChannel (src/journal/context.ts).
import { mountJournalDashboard } from './ui/journalDashboard';

mountJournalDashboard({ standalone: true });
