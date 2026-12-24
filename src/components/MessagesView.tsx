import React, { useMemo, useState } from 'react';
import { ALLOWED_MESSAGE_TOPICS, MessageState, MessageTopic } from '../shared/types.ts';
import { diffHotelMinutes, formatHotelClockShort, formatRemainingMinutes } from '../shared/time.ts';

interface MessagesViewProps {
  messages: MessageState[];
  hotelTime: string | null;
  onAcknowledgeEscalation: (messageId: string) => Promise<void>;
  onManualReply: (payload: {
    message_id: string;
    text: string;
    topics: MessageTopic[];
    escalate: boolean;
  }) => Promise<void>;
}

type MsgFilter = 'all' | 'review' | 'safety' | 'refund' | 'pending' | 'replied';

function formatTopic(topic: MessageTopic): string {
  return topic.replace(/_/g, ' ');
}

export function MessagesView({
  messages,
  hotelTime,
  onAcknowledgeEscalation,
  onManualReply,
}: MessagesViewProps) {
  const [filter, setFilter] = useState<MsgFilter>('all');
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [draftTopics, setDraftTopics] = useState<MessageTopic[]>(['question']);
  const [draftEscalate, setDraftEscalate] = useState(false);

  const filtered = useMemo(() => {
    return messages.filter((m) => {
      if (filter === 'review') return m.needsOperatorReview;
      if (filter === 'safety') return m.topics.includes('safety');
      if (filter === 'refund') return m.topics.includes('refund');
      if (filter === 'pending') return !m.replied;
      if (filter === 'replied') return m.replied;
      return true;
    });
  }, [messages, filter]);

  const tabs: Array<{ key: MsgFilter; label: string }> = [
    { key: 'all', label: `All (${messages.length})` },
    {
      key: 'review',
      label: `Escalations (${messages.filter((m) => m.needsOperatorReview).length})`,
    },
    { key: 'safety', label: 'Safety' },
    { key: 'refund', label: 'Refund' },
    { key: 'pending', label: 'Pending' },
    { key: 'replied', label: 'Replied' },
  ];

  function toggleTopic(topic: MessageTopic) {
    setDraftTopics((prev) =>
      prev.includes(topic) ? prev.filter((t) => t !== topic) : [...prev, topic]
    );
  }

  return (
    <div className="space-y-4">
      <div className="bg-white border border-[#E2E8F0] rounded-md px-5 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-[#F1F5F9] rounded-md">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setFilter(t.key)}
              className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filter === t.key
                  ? 'bg-white text-[#0F172A] shadow-sm'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <span className="text-xs font-mono tabular-nums text-[#64748B]">
          30m safety · 2h standard
        </span>
      </div>

      {filtered.length === 0 ? (
        <div className="bg-white border border-[#E2E8F0] rounded-md px-6 py-16 text-center text-sm text-[#64748B]">
          No guest messages.
        </div>
      ) : (
        <div className="bg-white border border-[#E2E8F0] rounded-md divide-y divide-[#E2E8F0]">
          {filtered.map((msg) => {
            const rem = !msg.replied
              ? diffHotelMinutes(hotelTime, msg.slaDeadline)
              : null;
            const isSafety = msg.topics.includes('safety');
            const isRefund = msg.topics.includes('refund');

            return (
              <div key={msg.messageId} className="p-5 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-semibold text-[#0F172A]">
                        {msg.guestName || 'Guest'}
                      </span>
                      {msg.room && (
                        <>
                          <span className="text-[#CBD5E1]">·</span>
                          <span className="font-mono text-xs text-[#475569]">
                            Room {msg.room}
                          </span>
                        </>
                      )}
                      <span className="text-[#CBD5E1]">·</span>
                      <span className="font-mono text-xs text-[#64748B]">
                        {msg.messageId}
                      </span>
                    </div>
                    <div className="text-xs text-[#64748B]">
                      <span className="text-[#0F172A] font-medium capitalize">
                        {msg.topics.map(formatTopic).join(' · ')}
                      </span>
                      <span className="mx-1.5 text-[#CBD5E1]">·</span>
                      <span className="font-mono tabular-nums">
                        {formatHotelClockShort(msg.receivedAt)}
                      </span>
                      {msg.escalate && (
                        <>
                          <span className="mx-1.5 text-[#CBD5E1]">·</span>
                          <span className="text-[#DC2626] font-semibold">
                            Escalated{isSafety ? ' (safety)' : isRefund ? ' (refund)' : ''}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    {!msg.replied ? (
                      <span
                        className={`font-mono text-xs tabular-nums ${
                          isSafety || (rem !== null && rem <= 15)
                            ? 'text-[#DC2626] font-semibold'
                            : 'text-[#D97706]'
                        }`}
                      >
                        Due {formatHotelClockShort(msg.slaDeadline)} ·{' '}
                        {formatRemainingMinutes(rem)}
                      </span>
                    ) : (
                      <span className="text-xs font-mono tabular-nums text-[#16A34A] font-medium">
                        Replied {formatHotelClockShort(msg.repliedAt)}
                      </span>
                    )}

                    {msg.needsOperatorReview && (
                      <button
                        type="button"
                        onClick={() => void onAcknowledgeEscalation(msg.messageId)}
                        className="px-2.5 py-1 text-xs font-medium border border-[#FCA5A5] text-[#DC2626] bg-white rounded-md hover:bg-[#FEF2F2] cursor-pointer whitespace-nowrap"
                      >
                        Mark reviewed
                      </button>
                    )}
                  </div>
                </div>

                <p className="text-sm text-[#0F172A] bg-[#F8FAFC] px-4 py-3 rounded-md border border-[#E2E8F0]">
                  {msg.text}
                </p>

                {msg.escalationReasons.length > 0 && (
                  <p className="text-xs text-[#DC2626]">
                    {msg.escalationReasons.join(' · ')}
                  </p>
                )}

                {msg.replied && msg.replyText ? (
                  <div className="pt-2.5 border-t border-[#F1F5F9] text-xs text-[#475569] space-y-0.5">
                    <div className="font-medium text-[#64748B]">Sent reply</div>
                    <p className="text-[#0F172A]">{msg.replyText}</p>
                  </div>
                ) : replyTargetId === msg.messageId ? (
                  <div className="space-y-3 pt-2.5 border-t border-[#E2E8F0]">
                    <textarea
                      rows={3}
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      placeholder="Write reply..."
                      className="w-full px-3 py-2 text-xs border border-[#CBD5E1] rounded-md bg-white text-[#0F172A] focus:outline-none focus:border-[#0F4C81]"
                    />
                    <div className="flex flex-wrap items-center gap-1.5">
                      {ALLOWED_MESSAGE_TOPICS.map((topic) => (
                        <button
                          key={topic}
                          type="button"
                          onClick={() => toggleTopic(topic)}
                          className={`px-2 py-1 text-[11px] rounded border capitalize cursor-pointer ${
                            draftTopics.includes(topic)
                              ? 'bg-[#0F4C81] text-white border-[#0F4C81]'
                              : 'bg-white text-[#475569] border-[#E2E8F0] hover:border-[#CBD5E1]'
                          }`}
                        >
                          {formatTopic(topic)}
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <label className="flex items-center gap-2 text-xs text-[#0F172A]">
                        <input
                          type="checkbox"
                          checked={
                            draftEscalate ||
                            draftTopics.includes('refund') ||
                            draftTopics.includes('safety')
                          }
                          onChange={(e) => setDraftEscalate(e.target.checked)}
                        />
                        Escalate to manager
                      </label>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setReplyTargetId(null)}
                          className="px-3 py-1.5 text-xs text-[#64748B] hover:text-[#0F172A] cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={!draftText.trim() || draftTopics.length === 0}
                          onClick={async () => {
                            await onManualReply({
                              message_id: msg.messageId,
                              text: draftText.trim(),
                              topics: draftTopics,
                              escalate:
                                draftEscalate ||
                                draftTopics.includes('refund') ||
                                draftTopics.includes('safety'),
                            });
                            setReplyTargetId(null);
                          }}
                          className="px-3 py-1.5 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] disabled:opacity-40 cursor-pointer"
                        >
                          Send reply
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div>
                    <button
                      type="button"
                      onClick={() => {
                        setReplyTargetId(msg.messageId);
                        setDraftTopics(msg.topics);
                        setDraftEscalate(msg.escalate);
                        setDraftText('');
                      }}
                      className="text-xs font-medium text-[#0F4C81] hover:underline cursor-pointer"
                    >
                      Reply
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

