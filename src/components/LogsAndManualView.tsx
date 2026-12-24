import React, { useState } from 'react';
import {
  ALLOWED_MESSAGE_TOPICS,
  ApiErrorEntry,
  BookingState,
  ConfigStatus,
  HotelEventRecord,
  LogEntry,
  MessageTopic,
  RoomState,
} from '../shared/types.ts';
import { formatHotelClockShort } from '../shared/time.ts';

interface LogsAndManualViewProps {
  logs: LogEntry[];
  apiErrors: ApiErrorEntry[];
  recentEvents: HotelEventRecord[];
  rooms: RoomState[];
  bookings: BookingState[];
  config: ConfigStatus;
  connected: boolean;
  eventCursor: string | number;
  onAssign: (bookingId: string, room: string) => Promise<void>;
  onClean: (room: string) => Promise<void>;
  onRepair: (room: string, issue?: string) => Promise<void>;
  onReply: (payload: {
    message_id: string;
    text: string;
    topics: MessageTopic[];
    escalate: boolean;
  }) => Promise<void>;
}

type LogTab = 'logs' | 'errors' | 'events';

function formatTopic(topic: MessageTopic): string {
  return topic.replace(/_/g, ' ');
}

export function LogsAndManualView({
  logs,
  apiErrors,
  recentEvents,
  rooms,
  bookings,
  config,
  connected,
  eventCursor,
  onAssign,
  onClean,
  onRepair,
  onReply,
}: LogsAndManualViewProps) {
  const [tab, setTab] = useState<LogTab>('logs');
  const [assignBookingId, setAssignBookingId] = useState('');
  const [assignRoom, setAssignRoom] = useState('');
  const [cleanRoom, setCleanRoom] = useState('');
  const [repairRoom, setRepairRoom] = useState('');
  const [repairIssue, setRepairIssue] = useState('');
  const [replyMsgId, setReplyMsgId] = useState('');
  const [replyText, setReplyText] = useState('');
  const [replyTopics, setReplyTopics] = useState<MessageTopic[]>(['question']);
  const [replyEscalate, setReplyEscalate] = useState(false);

  function toggleReplyTopic(topic: MessageTopic) {
    setReplyTopics((prev) =>
      prev.includes(topic) ? prev.filter((t) => t !== topic) : [...prev, topic]
    );
  }

  function levelTone(level: LogEntry['level']): string {
    switch (level) {
      case 'error':
        return 'text-[#DC2626]';
      case 'warn':
        return 'text-[#D97706]';
      case 'action':
        return 'text-[#0F4C81] font-medium';
      case 'decision':
        return 'text-[#16A34A]';
      default:
        return 'text-[#475569]';
    }
  }

  return (
    <div className="space-y-6">
      <div className="bg-white border border-[#E2E8F0] rounded-md px-5 py-3.5">
        <div className="text-xs font-semibold text-[#0F172A] mb-2.5">System diagnostics</div>
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-x-6 gap-y-2.5 text-xs">
          <div>
            <div className="text-[11px] text-[#64748B]">Connection</div>
            <div className={`font-medium ${connected ? 'text-[#16A34A]' : 'text-[#DC2626]'}`}>
              {connected ? 'Online' : 'Offline'}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#64748B]">Event cursor</div>
            <div className="font-mono tabular-nums text-[#0F172A]">{String(eventCursor)}</div>
          </div>
          <div>
            <div className="text-[11px] text-[#64748B]">API key</div>
            <div className={`font-medium ${config.hotelApiConfigured ? 'text-[#16A34A]' : 'text-[#DC2626]'}`}>
              {config.hotelApiConfigured ? 'Configured' : 'Missing'}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#64748B]">Rate limit</div>
            <div className="font-mono tabular-nums text-[#0F172A]">{config.maxRps} req/s</div>
          </div>
          <div>
            <div className="text-[11px] text-[#64748B]">Reasoning</div>
            <div className="font-medium text-[#0F172A] truncate">
              {config.geminiConfigured ? config.geminiModel : 'Deterministic'}
            </div>
          </div>
          <div className="min-w-0">
            <div className="text-[11px] text-[#64748B]">Endpoint</div>
            <div className="font-mono text-[#0F172A] truncate" title={config.hotelApiBaseUrl}>
              {config.hotelApiBaseUrl}
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-7 bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
          <div className="px-5 py-3 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
            <div className="flex items-center gap-1 p-1 bg-[#F1F5F9] rounded-md">
              <button
                type="button"
                onClick={() => setTab('logs')}
                className={`px-3 py-1 text-xs font-medium rounded cursor-pointer whitespace-nowrap ${
                  tab === 'logs'
                    ? 'bg-white text-[#0F172A] shadow-sm'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                Activity ({logs.length})
              </button>
              <button
                type="button"
                onClick={() => setTab('errors')}
                className={`px-3 py-1 text-xs font-medium rounded cursor-pointer whitespace-nowrap ${
                  tab === 'errors'
                    ? 'bg-white text-[#0F172A] shadow-sm'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                API errors ({apiErrors.length})
              </button>
              <button
                type="button"
                onClick={() => setTab('events')}
                className={`px-3 py-1 text-xs font-medium rounded cursor-pointer whitespace-nowrap ${
                  tab === 'events'
                    ? 'bg-white text-[#0F172A] shadow-sm'
                    : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
              >
                Events ({recentEvents.length})
              </button>
            </div>
          </div>

          <div className="max-h-[600px] overflow-y-auto divide-y divide-[#E2E8F0]">
            {tab === 'logs' &&
              (logs.length === 0 ? (
                <div className="px-5 py-12 text-center text-xs text-[#64748B]">
                  No log entries.
                </div>
              ) : (
                logs.map((entry) => (
                  <div key={entry.id} className="px-5 py-2.5 text-xs hover:bg-[#F8FAFC]">
                    <div className="flex items-baseline gap-2 font-mono tabular-nums text-[11px]">
                      <span className="text-[#64748B] shrink-0">
                        {entry.hotelTime ? formatHotelClockShort(entry.hotelTime) : '--:--'}
                      </span>
                      <span className={`uppercase shrink-0 ${levelTone(entry.level)}`}>
                        {entry.level}
                      </span>
                      <span className="text-[#94A3B8] shrink-0">{entry.category}</span>
                    </div>
                    <p className="text-[#0F172A] mt-0.5 leading-relaxed">{entry.message}</p>
                  </div>
                ))
              ))}

            {tab === 'errors' &&
              (apiErrors.length === 0 ? (
                <div className="px-5 py-12 text-center text-xs text-[#64748B]">
                  No API errors.
                </div>
              ) : (
                apiErrors.map((err) => (
                  <div key={err.id} className="px-5 py-3 text-xs hover:bg-[#FEF2F2]/40">
                    <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="text-[#DC2626] font-semibold">
                        {err.method} {err.path}
                        {err.statusCode ? ` (${err.statusCode})` : ''}
                      </span>
                      <span className="text-[#64748B]">
                        {err.hotelTime ? formatHotelClockShort(err.hotelTime) : '—'}
                        {err.reconciled ? ' · Reconciled' : ''}
                      </span>
                    </div>
                    <p className="text-[#0F172A] mt-1">{err.message}</p>
                  </div>
                ))
              ))}

            {tab === 'events' &&
              (recentEvents.length === 0 ? (
                <div className="px-5 py-12 text-center text-xs text-[#64748B]">
                  No events received.
                </div>
              ) : (
                recentEvents.map((evt) => (
                  <div key={`${evt.id}-${evt.type}`} className="px-5 py-2.5 text-xs hover:bg-[#F8FAFC]">
                    <div className="flex items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="text-[#0F4C81] font-medium">{evt.type}</span>
                      <span className="text-[#64748B] tabular-nums">
                        {formatHotelClockShort(evt.hotelTime)} · #{evt.id}
                      </span>
                    </div>
                    <p className="text-[#0F172A] mt-0.5">{evt.summary}</p>
                  </div>
                ))
              ))}
          </div>
        </div>

        <div className="xl:col-span-5 bg-white border border-[#E2E8F0] rounded-md divide-y divide-[#E2E8F0]">
          <div className="px-5 py-4">
            <h2 className="text-base font-semibold text-[#0F172A]">Manual actions</h2>
          </div>

          <form
            className="p-5 space-y-2.5"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!assignBookingId.trim() || !assignRoom.trim()) return;
              await onAssign(assignBookingId.trim(), assignRoom.trim());
            }}
          >
            <div className="text-xs font-semibold text-[#0F172A]">Assign room</div>
            <div className="grid grid-cols-2 gap-2">
              <input
                list="booking-ids"
                value={assignBookingId}
                onChange={(e) => setAssignBookingId(e.target.value)}
                placeholder="Booking ID"
                className="px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] font-mono focus:outline-none focus:border-[#0F4C81]"
              />
              <datalist id="booking-ids">
                {bookings
                  .filter((b) => b.status === 'arrived' || b.status === 'confirmed')
                  .map((b) => (
                    <option key={b.bookingId} value={b.bookingId}>
                      {b.guestName} ({b.requestedType})
                    </option>
                  ))}
              </datalist>
              <input
                list="room-ids"
                value={assignRoom}
                onChange={(e) => setAssignRoom(e.target.value)}
                placeholder="Room"
                className="px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] font-mono focus:outline-none focus:border-[#0F4C81]"
              />
              <datalist id="room-ids">
                {rooms.map((r) => (
                  <option key={r.room} value={r.room}>
                    {r.type} (F{r.floor})
                  </option>
                ))}
              </datalist>
            </div>
            <button
              type="submit"
              className="px-3.5 py-1.5 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] cursor-pointer"
            >
              Assign
            </button>
          </form>

          <form
            className="p-5 space-y-2.5"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!cleanRoom.trim()) return;
              await onClean(cleanRoom.trim());
            }}
          >
            <div className="text-xs font-semibold text-[#0F172A]">Clean room</div>
            <div className="flex gap-2">
              <input
                list="room-ids"
                value={cleanRoom}
                onChange={(e) => setCleanRoom(e.target.value)}
                placeholder="Room"
                className="flex-1 px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] font-mono focus:outline-none focus:border-[#0F4C81]"
              />
              <button
                type="submit"
                className="px-3.5 py-1.5 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] cursor-pointer whitespace-nowrap"
              >
                Start clean
              </button>
            </div>
          </form>

          <form
            className="p-5 space-y-2.5"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!repairRoom.trim()) return;
              await onRepair(repairRoom.trim(), repairIssue.trim() || undefined);
            }}
          >
            <div className="text-xs font-semibold text-[#0F172A]">Request repair</div>
            <div className="grid grid-cols-3 gap-2">
              <input
                list="room-ids"
                value={repairRoom}
                onChange={(e) => setRepairRoom(e.target.value)}
                placeholder="Room"
                className="px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] font-mono focus:outline-none focus:border-[#0F4C81]"
              />
              <input
                value={repairIssue}
                onChange={(e) => setRepairIssue(e.target.value)}
                placeholder="Issue"
                className="col-span-2 px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] focus:outline-none focus:border-[#0F4C81]"
              />
            </div>
            <button
              type="submit"
              className="px-3.5 py-1.5 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] cursor-pointer"
            >
              Request repair
            </button>
          </form>

          <form
            className="p-5 space-y-2.5"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!replyMsgId.trim() || !replyText.trim() || replyTopics.length === 0) return;
              await onReply({
                message_id: replyMsgId.trim(),
                text: replyText.trim(),
                topics: replyTopics,
                escalate:
                  replyEscalate ||
                  replyTopics.includes('refund') ||
                  replyTopics.includes('safety'),
              });
            }}
          >
            <div className="text-xs font-semibold text-[#0F172A]">Send reply</div>
            <input
              value={replyMsgId}
              onChange={(e) => setReplyMsgId(e.target.value)}
              placeholder="Message ID"
              className="w-full px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] font-mono focus:outline-none focus:border-[#0F4C81]"
            />
            <textarea
              rows={2}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder="Write reply..."
              className="w-full px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] focus:outline-none focus:border-[#0F4C81]"
            />
            <div className="flex flex-wrap gap-1.5">
              {ALLOWED_MESSAGE_TOPICS.map((topic) => (
                <button
                  key={topic}
                  type="button"
                  onClick={() => toggleReplyTopic(topic)}
                  className={`px-2 py-0.5 text-[11px] rounded border capitalize cursor-pointer ${
                    replyTopics.includes(topic)
                      ? 'bg-[#0F4C81] text-white border-[#0F4C81]'
                      : 'bg-white text-[#475569] border-[#E2E8F0] hover:border-[#CBD5E1]'
                  }`}
                >
                  {formatTopic(topic)}
                </button>
              ))}
            </div>
            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-1.5 text-xs text-[#475569]">
                <input
                  type="checkbox"
                  checked={
                    replyEscalate ||
                    replyTopics.includes('refund') ||
                    replyTopics.includes('safety')
                  }
                  onChange={(e) => setReplyEscalate(e.target.checked)}
                />
                Escalate
              </label>
              <button
                type="submit"
                className="px-3.5 py-1.5 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] cursor-pointer"
              >
                Send reply
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

