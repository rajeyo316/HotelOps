/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Building2,
  ClipboardList,
  FileBarChart2,
  Inbox,
  Play,
  RefreshCw,
  Square,
  Terminal,
  Users,
} from 'lucide-react';
import { DashboardSnapshot, MessageTopic } from './shared/types.ts';
import { formatHotelClockShort } from './shared/time.ts';
import { FloorMapView } from './components/FloorMapView.tsx';
import { ArrivalsView } from './components/ArrivalsView.tsx';
import { MessagesView } from './components/MessagesView.tsx';
import { QueuesView } from './components/QueuesView.tsx';
import { NoticesView } from './components/NoticesView.tsx';
import { LogsAndManualView } from './components/LogsAndManualView.tsx';
import { ReportView } from './components/ReportView.tsx';
import { AssessmentMonitorView } from './components/AssessmentMonitorView.tsx';

type NavView =
  | 'overview'
  | 'performance'
  | 'arrivals'
  | 'messages'
  | 'queues'
  | 'notices'
  | 'logs'
  | 'report';

interface FeedbackBanner {
  type: 'ok' | 'error';
  message: string;
}

export default function App() {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [activeView, setActiveView] = useState<NavView>('overview');
  const [loading, setLoading] = useState(true);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    let active = true;
    let source: EventSource | null = null;

    async function loadInitial() {
      try {
        const res = await fetch('/api/state');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as DashboardSnapshot;
        if (active) {
          setSnapshot(data);
          setStreamError(null);
        }
      } catch {
        if (active) {
          setStreamError('Unable to reach server.');
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void loadInitial();

    try {
      source = new EventSource('/api/stream');
      source.onmessage = (event) => {
        if (!active) return;
        try {
          const data = JSON.parse(event.data) as DashboardSnapshot;
          setSnapshot(data);
          setStreamError(null);
          setLoading(false);
        } catch {
          // ignore malformed heartbeat/chunk
        }
      };
      source.onerror = () => {
        if (active) {
          setStreamError('Live updates interrupted. Reconnecting…');
        }
      };
    } catch {
      // Fallback polling if SSE blocked
    }

    return () => {
      active = false;
      source?.close();
    };
  }, []);

  function showBanner(type: 'ok' | 'error', message: string) {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((prev) => (prev?.message === message ? null : prev));
    }, 5000);
  }

  async function postJson(url: string, body?: Record<string, unknown>): Promise<boolean> {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = (await res.json()) as {
        ok?: boolean;
        message?: string;
        snapshot?: DashboardSnapshot;
      };
      if (data.snapshot) setSnapshot(data.snapshot);
      if (!res.ok || data.ok === false) {
        showBanner('error', data.message || `Action failed (${res.status}).`);
        return false;
      }
      if (data.message) showBanner('ok', data.message);
      return true;
    } catch (err) {
      showBanner('error', err instanceof Error ? err.message : 'Request failed.');
      return false;
    }
  }

  async function handleSync() {
    setSyncing(true);
    try {
      await postJson('/api/engine/sync');
    } finally {
      setSyncing(false);
    }
  }

  const navItems: Array<{
    key: NavView;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    count?: number;
    alert?: boolean;
  }> = [
    { key: 'overview', label: 'Rooms', icon: Building2 },
    {
      key: 'arrivals',
      label: 'Arrivals',
      icon: Users,
      count: snapshot?.summary.arrivalsWaiting,
      alert: (snapshot?.summary.arrivalsWaiting ?? 0) > 0,
    },
    {
      key: 'messages',
      label: 'Messages',
      icon: Inbox,
      count: snapshot?.summary.messagesNeedingReview || snapshot?.summary.messagesPending,
      alert: (snapshot?.summary.messagesNeedingReview ?? 0) > 0,
    },
    {
      key: 'queues',
      label: 'Housekeeping',
      icon: ClipboardList,
      count: (snapshot?.summary.dirtyRooms ?? 0) + (snapshot?.summary.repairPending ?? 0),
    },
    {
      key: 'notices',
      label: 'Notices',
      icon: AlertTriangle,
      count: snapshot?.summary.noticesActive,
      alert: (snapshot?.summary.noticesActive ?? 0) > 0,
    },
    {
      key: 'performance',
      label: 'Performance',
      icon: Activity,
      count: snapshot?.performance.incidentCount,
      alert: (snapshot?.performance.criticalCount ?? 0) > 0,
    },
    { key: 'report', label: 'Daily Report', icon: FileBarChart2 },
    { key: 'logs', label: 'Operations Log', icon: Terminal },
  ];

  const currentNav = navItems.find((n) => n.key === activeView);
  const isRunning = snapshot?.automationMode === 'active';
  const dayLabel =
    snapshot?.dayStatus === 'running'
      ? 'Open'
      : snapshot?.dayStatus === 'finished'
        ? 'Closed'
        : snapshot?.dayStatus === 'not_started'
          ? 'Not started'
          : 'Waiting';

  return (
    <div className="min-h-screen flex bg-[#F8FAFC] text-[#0F172A]">
      {/* Left Navigation Sidebar */}
      <aside className="w-56 shrink-0 bg-white border-r border-[#E2E8F0] hidden md:flex flex-col">
        <div className="h-16 px-5 flex items-center border-b border-[#E2E8F0]">
          <span className="font-display text-[17px] font-bold tracking-tight text-[#0F172A] whitespace-nowrap">
            HotelOps
          </span>
        </div>

        <nav className="flex-1 py-4 px-3 space-y-0.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setActiveView(item.key)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-md text-[13px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-[#EFF6FF] text-[#0F4C81]'
                    : 'text-[#475569] hover:bg-[#F8FAFC] hover:text-[#0F172A]'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 shrink-0 stroke-[1.75]" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.count !== undefined && item.count > 0 && (
                  <span
                    className={`font-mono tabular-nums text-[11px] shrink-0 ${
                      item.alert ? 'text-[#DC2626] font-semibold' : 'text-[#64748B]'
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="px-5 py-4 border-t border-[#E2E8F0] space-y-2 text-xs text-[#64748B]">
          <div className="flex items-center justify-between">
            <span>Status</span>
            <span
              className={
                snapshot?.connected
                  ? 'text-[#16A34A] font-medium'
                  : 'text-[#DC2626] font-medium'
              }
            >
              {snapshot?.connected ? 'Online' : 'Offline'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Mode</span>
            <span className="font-medium text-[#0F172A]">
              {isRunning ? 'Autonomous' : 'Read-only'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar */}
        <header className="h-16 bg-white border-b border-[#E2E8F0] px-5 lg:px-8 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-4 min-w-0">
            <h1 className="text-sm font-semibold text-[#0F172A] truncate">
              <span className="text-[#64748B] font-normal hidden sm:inline">Azzurro Hotels / </span>
              <span>{currentNav?.label}</span>
            </h1>

            <div className="hidden lg:flex items-center gap-2.5 text-xs text-[#64748B] pl-4 border-l border-[#E2E8F0] whitespace-nowrap">
              <span className="font-mono tabular-nums text-[#0F172A] font-medium">
                {snapshot?.hotelTime ? formatHotelClockShort(snapshot.hotelTime) : '—'}
              </span>
              <span aria-hidden="true">·</span>
              <span>{dayLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleSync()}
              disabled={syncing}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-[#CBD5E1] bg-white text-[#0F172A] rounded-md hover:bg-[#F8FAFC] disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
              Sync
            </button>

            {isRunning ? (
              <button
                type="button"
                onClick={() => void postJson('/api/engine/stop')}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#DC2626] text-white rounded-md hover:bg-[#B91C1C] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Square className="w-3.5 h-3.5" />
                Stop operations
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void postJson('/api/engine/start')}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5" />
                Start operations
              </button>
            )}
          </div>
        </header>

        {/* Mobile Nav Strip */}
        <div className="md:hidden bg-white border-b border-[#E2E8F0] px-3 py-2 flex gap-1 overflow-x-auto">
          {navItems.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setActiveView(item.key)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                activeView === item.key
                  ? 'bg-[#EFF6FF] text-[#0F4C81]'
                  : 'text-[#64748B]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Workspace Viewport */}
        <main className="flex-1 px-5 py-6 lg:px-8 lg:py-7 space-y-6 max-w-[1440px] w-full mx-auto">
          {streamError && (
            <div className="bg-[#FEF2F2] border border-[#FCA5A5] rounded-md px-4 py-2.5 text-xs text-[#991B1B]">
              {streamError}
            </div>
          )}

          {feedback && (
            <div
              className={`rounded-md px-4 py-2.5 text-xs border ${
                feedback.type === 'ok'
                  ? 'bg-[#F0FDF4] border-[#86EFAC] text-[#166534]'
                  : 'bg-[#FEF2F2] border-[#FCA5A5] text-[#991B1B]'
              }`}
            >
              {feedback.message}
            </div>
          )}

          {loading || !snapshot ? (
            <div className="bg-white border border-[#E2E8F0] rounded-md py-16 text-center text-sm text-[#64748B]">
              Loading hotel data…
            </div>
          ) : (
            <>
              {activeView === 'overview' && (
                <FloorMapView
                  rooms={snapshot.rooms}
                  bookings={snapshot.bookings}
                  notices={snapshot.notices}
                  hotelTime={snapshot.hotelTime}
                  connected={snapshot.connected}
                  onClean={async (room) => {
                    await postJson('/api/manual/clean', { room });
                  }}
                  onRepair={async (room, issue) => {
                    await postJson('/api/manual/repair', { room, issue });
                  }}
                  onAssign={async (booking_id, room) => {
                    await postJson('/api/manual/assign', { booking_id, room });
                  }}
                  onToggleRestrict={async (room, restricted, reason) => {
                    await postJson('/api/rooms/restrict', { room, restricted, reason });
                  }}
                  onOpenNotices={() => setActiveView('notices')}
                />
              )}

              {activeView === 'arrivals' && (
                <ArrivalsView
                  bookings={snapshot.bookings}
                  hotelTime={snapshot.hotelTime}
                />
              )}

              {activeView === 'messages' && (
                <MessagesView
                  messages={snapshot.messages}
                  hotelTime={snapshot.hotelTime}
                  onAcknowledgeEscalation={async (messageId) => {
                    await postJson(`/api/messages/${encodeURIComponent(messageId)}/acknowledge`);
                  }}
                  onManualReply={async (payload: {
                    message_id: string;
                    text: string;
                    topics: MessageTopic[];
                    escalate: boolean;
                  }) => {
                    await postJson('/api/manual/reply', payload);
                  }}
                />
              )}

              {activeView === 'queues' && (
                <QueuesView
                  housekeepingQueue={snapshot.housekeepingQueue}
                  maintenanceQueue={snapshot.maintenanceQueue}
                  activeCleaners={snapshot.activeCleaners}
                  maxCleaners={snapshot.maxCleaners}
                  activeRepairs={snapshot.activeRepairs}
                  maxRepairs={snapshot.maxRepairs}
                  hotelTime={snapshot.hotelTime}
                  onDispatchClean={async (room) => {
                    await postJson('/api/manual/clean', { room });
                  }}
                  onDispatchRepair={async (room, issue) => {
                    await postJson('/api/manual/repair', { room, issue });
                  }}
                />
              )}

              {activeView === 'notices' && (
                <NoticesView
                  notices={snapshot.notices}
                  hotelTime={snapshot.hotelTime}
                  onExecuteAction={async (noticeId, actionId) => {
                    await postJson(
                      `/api/notices/${encodeURIComponent(noticeId)}/actions/${encodeURIComponent(actionId)}/execute`
                    );
                  }}
                  onDismissAction={async (noticeId, actionId) => {
                    await postJson(
                      `/api/notices/${encodeURIComponent(noticeId)}/actions/${encodeURIComponent(actionId)}/dismiss`
                    );
                  }}
                />
              )}

              {activeView === 'logs' && (
                <LogsAndManualView
                  config={snapshot.config}
                  connected={snapshot.connected}
                  eventCursor={snapshot.eventCursor}
                  logs={snapshot.logs}
                  apiErrors={snapshot.apiErrors}
                  recentEvents={snapshot.recentEvents}
                  rooms={snapshot.rooms}
                  bookings={snapshot.bookings}
                  onAssign={async (booking_id, room) => {
                    await postJson('/api/manual/assign', { booking_id, room });
                  }}
                  onClean={async (room) => {
                    await postJson('/api/manual/clean', { room });
                  }}
                  onRepair={async (room, issue) => {
                    await postJson('/api/manual/repair', { room, issue });
                  }}
                  onReply={async (payload) => {
                    await postJson('/api/manual/reply', payload);
                  }}
                />
              )}

              {activeView === 'performance' && (
                <AssessmentMonitorView
                  snapshot={snapshot}
                  onOpenReport={() => setActiveView('report')}
                />
              )}

              {activeView === 'report' && <ReportView snapshot={snapshot} />}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
