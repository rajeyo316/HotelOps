import React, { useMemo, useState } from 'react';
import { BookingState, NoticeState, RoomState } from '../shared/types.ts';
import { diffHotelMinutes, formatHotelClockShort, formatRemainingMinutes } from '../shared/time.ts';
import { AlertTriangle } from 'lucide-react';

interface FloorMapViewProps {
  rooms: RoomState[];
  bookings: BookingState[];
  notices: NoticeState[];
  hotelTime: string | null;
  connected: boolean;
  onClean: (room: string) => Promise<void>;
  onRepair: (room: string, issue?: string) => Promise<void>;
  onAssign: (bookingId: string, room: string) => Promise<void>;
  onToggleRestrict: (room: string, restricted: boolean, reason?: string) => Promise<void>;
  onOpenNotices: () => void;
}

type RoomFilter = 'all' | 'available' | 'occupied' | 'dirty' | 'cleaning' | 'repair' | 'restricted';

const FLOORS = [4, 3, 2, 1];

export function FloorMapView({
  rooms,
  bookings,
  notices,
  hotelTime,
  connected,
  onClean,
  onRepair,
  onAssign,
  onToggleRestrict,
  onOpenNotices,
}: FloorMapViewProps) {
  const [filter, setFilter] = useState<RoomFilter>('all');
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [assignBookingId, setAssignBookingId] = useState('');
  const [restrictReason, setRestrictReason] = useState('');
  const [repairIssue, setRepairIssue] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const activeNotices = notices.filter((n) => n.status !== 'resolved');

  const roomsByFloor = useMemo(() => {
    const map = new Map<number, RoomState[]>();
    for (const f of FLOORS) map.set(f, []);
    for (const r of rooms) {
      const list = map.get(r.floor) ?? [];
      list.push(r);
      map.set(r.floor, list);
    }
    for (const [, list] of map) {
      list.sort((a, b) => a.numberOnFloor - b.numberOnFloor);
    }
    return map;
  }, [rooms]);

  const selectedRoom = rooms.find((r) => r.room === selectedRoomId) ?? null;

  const waitingBookings = useMemo(
    () => bookings.filter((b) => b.status === 'arrived' && !b.assignedRoom),
    [bookings]
  );

  function matchesFilter(room: RoomState): boolean {
    switch (filter) {
      case 'available':
        return (
          !room.occupied &&
          room.clean &&
          !room.cleaning &&
          !room.repairing &&
          !room.noticeRestricted
        );
      case 'occupied':
        return room.occupied;
      case 'dirty':
        return !room.clean && !room.cleaning && !room.occupied;
      case 'cleaning':
        return room.cleaning;
      case 'repair':
        return room.repairing || room.needsRepair || room.outOfOrder;
      case 'restricted':
        return room.noticeRestricted;
      default:
        return true;
    }
  }

  function getRoomStatusInfo(room: RoomState): {
    label: string;
    toneClass: string;
    surfaceClass: string;
  } {
    if (room.noticeRestricted) {
      return {
        label: 'Hold',
        toneClass: 'text-[#DC2626]',
        surfaceClass: 'bg-[#FEF2F2] border-[#FCA5A5]',
      };
    }
    if (room.repairing) {
      return {
        label: 'Repairing',
        toneClass: 'text-[#D97706]',
        surfaceClass: 'bg-[#FFFBEB] border-[#FCD34D]',
      };
    }
    if (room.needsRepair || room.outOfOrder) {
      return {
        label: 'Maintenance',
        toneClass: 'text-[#DC2626]',
        surfaceClass: 'bg-[#FEF2F2] border-[#FCA5A5]',
      };
    }
    if (room.cleaning) {
      return {
        label: 'Cleaning',
        toneClass: 'text-[#0F4C81]',
        surfaceClass: 'bg-[#EFF6FF] border-[#93C5FD]',
      };
    }
    if (room.occupied) {
      return {
        label: 'Occupied',
        toneClass: 'text-[#0F172A]',
        surfaceClass: 'bg-[#F1F5F9] border-[#CBD5E1]',
      };
    }
    if (!room.clean) {
      return {
        label: 'Dirty',
        toneClass: 'text-[#D97706]',
        surfaceClass: 'bg-[#FFFBEB] border-[#FCD34D]',
      };
    }
    return {
      label: 'Ready',
      toneClass: 'text-[#16A34A]',
      surfaceClass: 'bg-white border-[#E2E8F0]',
    };
  }

  async function runAction(label: string, fn: () => Promise<void>) {
    setBusyAction(label);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  }

  const filterButtons: Array<{ key: RoomFilter; label: string }> = [
    { key: 'all', label: 'All' },
    { key: 'available', label: 'Ready' },
    { key: 'occupied', label: 'Occupied' },
    { key: 'dirty', label: 'Dirty' },
    { key: 'cleaning', label: 'Cleaning' },
    { key: 'repair', label: 'Maintenance' },
    { key: 'restricted', label: 'Hold' },
  ];

  const occupiedCount = rooms.filter((r) => r.occupied).length;
  const readyCount = rooms.filter(
    (r) => !r.occupied && r.clean && !r.cleaning && !r.repairing && !r.noticeRestricted
  ).length;
  const dirtyCount = rooms.filter((r) => !r.clean && !r.cleaning && !r.occupied).length;
  const cleaningCount = rooms.filter((r) => r.cleaning).length;

  return (
    <div className="space-y-6">
      {activeNotices.length > 0 && (
        <div className="bg-[#FEF2F2] border border-[#FCA5A5] rounded-md px-5 py-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#991B1B]">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                {activeNotices.length} active notice{activeNotices.length > 1 ? 's' : ''}
              </span>
            </div>
            <p className="text-xs text-[#7F1D1D] truncate">
              {activeNotices[0].summary}
              {activeNotices[0].deadline
                ? ` · Due ${formatHotelClockShort(activeNotices[0].deadline)}`
                : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenNotices}
            className="px-3.5 py-2 text-xs font-semibold bg-[#DC2626] text-white rounded-md hover:bg-[#B91C1C] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Review notices
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 bg-white border border-[#E2E8F0] rounded-md divide-y lg:divide-y-0 lg:divide-x divide-[#E2E8F0]">
        <div className="px-5 py-4">
          <div className="text-xs text-[#64748B]">Ready</div>
          <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-[#16A34A]">
            {connected && rooms.length > 0 ? readyCount : '—'}
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="text-xs text-[#64748B]">Occupied</div>
          <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-[#0F172A]">
            {connected && rooms.length > 0 ? occupiedCount : '—'}
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="text-xs text-[#64748B]">Dirty</div>
          <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-[#D97706]">
            {connected && rooms.length > 0 ? dirtyCount : '—'}
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="text-xs text-[#64748B]">Cleaners</div>
          <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-[#0F4C81]">
            {connected && rooms.length > 0 ? `${cleaningCount} / 2` : '—'}
          </div>
        </div>
        <div className="px-5 py-4">
          <div className="text-xs text-[#64748B]">Waiting</div>
          <div
            className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${
              waitingBookings.length > 0 ? 'text-[#D97706]' : 'text-[#0F172A]'
            }`}
          >
            {connected && rooms.length > 0 ? waitingBookings.length : '—'}
          </div>
        </div>
      </div>

      {/* Floor Plan & Room Detail Split */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-8 bg-white border border-[#E2E8F0] rounded-md">
          <div className="px-5 py-4 border-b border-[#E2E8F0] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <h2 className="text-sm font-semibold text-[#0F172A]">Floor plan</h2>

            <div className="flex flex-wrap items-center gap-1 p-1 bg-[#F1F5F9] rounded-md">
              {filterButtons.map((btn) => (
                <button
                  key={btn.key}
                  type="button"
                  onClick={() => setFilter(btn.key)}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    filter === btn.key
                      ? 'bg-white text-[#0F172A] shadow-sm'
                      : 'text-[#64748B] hover:text-[#0F172A]'
                  }`}
                >
                  {btn.label}
                </button>
              ))}
            </div>
          </div>

          {rooms.length === 0 ? (
            <div className="px-6 py-20 text-center text-sm text-[#64748B]">
              {connected ? 'No rooms available.' : 'Awaiting hotel data.'}
            </div>
          ) : (
            <div className="divide-y divide-[#E2E8F0]">
              {FLOORS.map((floor) => {
                const floorRooms = roomsByFloor.get(floor) ?? [];
                return (
                  <div key={floor} className="p-4 sm:px-5">
                    <div className="flex items-center justify-between mb-3">
                      <span className="text-xs font-medium text-[#475569]">
                        Floor {floor}
                        {floor === 1 ? ' · Step-free' : ''}
                      </span>
                      <span className="text-xs font-mono tabular-nums text-[#94A3B8]">
                        {floorRooms.length}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                      {floorRooms.map((room) => {
                        const info = getRoomStatusInfo(room);
                        const active = matchesFilter(room);
                        const selected = selectedRoomId === room.room;
                        const cleanRem = room.cleaningDeadline
                          ? diffHotelMinutes(hotelTime, room.cleaningDeadline)
                          : null;

                        return (
                          <button
                            key={room.room}
                            type="button"
                            onClick={() => {
                              setSelectedRoomId(room.room);
                              setAssignBookingId(waitingBookings[0]?.bookingId ?? '');
                              setRestrictReason(room.noticeRestrictionReason ?? '');
                            }}
                            className={`text-left px-3 py-2.5 rounded-md border transition-colors cursor-pointer ${
                              info.surfaceClass
                            } ${
                              selected
                                ? 'ring-2 ring-[#0F4C81] border-[#0F4C81]'
                                : 'hover:border-[#94A3B8]'
                            } ${active ? 'opacity-100' : 'opacity-30'}`}
                          >
                            <div className="flex items-baseline justify-between gap-1">
                              <span className="font-mono text-sm font-semibold tabular-nums text-[#0F172A]">
                                {room.room}
                              </span>
                              <span className="text-[11px] text-[#64748B] capitalize">
                                {room.type}
                              </span>
                            </div>
                            <div className={`mt-1.5 text-xs font-medium ${info.toneClass}`}>
                              {info.label}
                            </div>
                            <div className="mt-0.5 text-[11px] text-[#64748B] truncate">
                              {room.occupied && room.currentGuestName
                                ? room.currentGuestName
                                : room.cleaning && room.cleaningExpectedFinish
                                  ? `Until ${formatHotelClockShort(room.cleaningExpectedFinish)}`
                                  : !room.clean && cleanRem !== null
                                    ? `Due ${formatRemainingMinutes(cleanRem)}`
                                    : room.repairing && room.repairExpectedFinish
                                      ? `Until ${formatHotelClockShort(room.repairExpectedFinish)}`
                                      : room.floor === 1
                                        ? 'Step-free'
                                        : '\u00A0'}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Room Details Panel */}
        <div className="xl:col-span-4 bg-white border border-[#E2E8F0] rounded-md">
          <div className="px-5 py-4 border-b border-[#E2E8F0]">
            <h3 className="text-sm font-semibold text-[#0F172A]">
              {selectedRoom ? `Room ${selectedRoom.room}` : 'Room details'}
            </h3>
            {selectedRoom && (
              <p className="text-xs text-[#64748B] mt-0.5 capitalize">
                Floor {selectedRoom.floor} · {selectedRoom.type}
                {selectedRoom.floor === 1 ? ' · Step-free' : ''}
              </p>
            )}
          </div>

          {!selectedRoom ? (
            <div className="px-5 py-12 text-center text-xs text-[#64748B]">
              Select a room to view details.
            </div>
          ) : (
            <div className="p-5 space-y-5">
              <div className="divide-y divide-[#F1F5F9] text-xs">
                <div className="flex items-center justify-between py-2">
                  <span className="text-[#64748B]">Status</span>
                  <span className={`font-medium ${getRoomStatusInfo(selectedRoom).toneClass}`}>
                    {getRoomStatusInfo(selectedRoom).label}
                  </span>
                </div>
                <div className="flex items-center justify-between py-2">
                  <span className="text-[#64748B]">Occupancy</span>
                  <span className="text-[#0F172A]">
                    {selectedRoom.occupied ? 'Occupied' : 'Vacant'}
                  </span>
                </div>
                <div className="flex items-center justify-between py-2">
                  <span className="text-[#64748B]">Housekeeping</span>
                  <span className="text-[#0F172A]">
                    {selectedRoom.cleaning
                      ? 'In progress'
                      : selectedRoom.clean
                        ? 'Clean'
                        : 'Dirty'}
                  </span>
                </div>
                {selectedRoom.currentGuestName && (
                  <div className="flex items-center justify-between py-2 gap-3">
                    <span className="text-[#64748B] shrink-0">Guest</span>
                    <span className="text-[#0F172A] font-medium truncate">
                      {selectedRoom.currentGuestName}
                      {selectedRoom.currentBookingId
                        ? ` (${selectedRoom.currentBookingId})`
                        : ''}
                    </span>
                  </div>
                )}
                {selectedRoom.cleaningDeadline && !selectedRoom.clean && (
                  <div className="flex items-center justify-between py-2">
                    <span className="text-[#64748B]">Clean due</span>
                    <span className="font-mono tabular-nums text-[#D97706]">
                      {formatHotelClockShort(selectedRoom.cleaningDeadline)} ·{' '}
                      {formatRemainingMinutes(
                        diffHotelMinutes(hotelTime, selectedRoom.cleaningDeadline)
                      )}
                    </span>
                  </div>
                )}
                {selectedRoom.repairIssue && (
                  <div className="py-2">
                    <div className="text-[#64748B]">Issue</div>
                    <div className="text-[#DC2626] mt-0.5">{selectedRoom.repairIssue}</div>
                  </div>
                )}
                {selectedRoom.noticeRestricted && selectedRoom.noticeRestrictionReason && (
                  <div className="py-2">
                    <div className="text-[#64748B]">Hold reason</div>
                    <div className="text-[#DC2626] mt-0.5">
                      {selectedRoom.noticeRestrictionReason}
                    </div>
                  </div>
                )}
                {Object.entries(selectedRoom.apiMeta.attributes).map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-2 py-2">
                    <span className="text-[#64748B]">{k}</span>
                    <span className="font-mono text-[#0F172A] text-right">{String(v)}</span>
                  </div>
                ))}
              </div>

              <div className="space-y-3 pt-1 border-t border-[#E2E8F0]">
                <div className="grid grid-cols-2 gap-2 pt-3">
                  <button
                    type="button"
                    disabled={
                      busyAction !== null ||
                      selectedRoom.occupied ||
                      selectedRoom.clean ||
                      selectedRoom.cleaning
                    }
                    onClick={() => runAction('clean', () => onClean(selectedRoom.room))}
                    className="px-3 py-2 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                  >
                    Clean room
                  </button>

                  <button
                    type="button"
                    disabled={busyAction !== null || selectedRoom.repairing}
                    onClick={() =>
                      runAction('repair', () =>
                        onRepair(
                          selectedRoom.room,
                          repairIssue.trim() || selectedRoom.repairIssue || undefined
                        )
                      )
                    }
                    className="px-3 py-2 text-xs font-medium border border-[#CBD5E1] bg-white text-[#0F172A] rounded-md hover:bg-[#F8FAFC] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                  >
                    Request repair
                  </button>
                </div>

                <input
                  type="text"
                  value={repairIssue}
                  onChange={(e) => setRepairIssue(e.target.value)}
                  placeholder="Maintenance note"
                  className="w-full px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] focus:outline-none focus:border-[#0F4C81]"
                />

                {!selectedRoom.occupied &&
                  selectedRoom.clean &&
                  !selectedRoom.cleaning &&
                  waitingBookings.length > 0 && (
                    <div className="pt-3 space-y-2 border-t border-[#E2E8F0]">
                      <label className="text-xs text-[#64748B] block">
                        Assign guest
                      </label>
                      <div className="flex gap-2">
                        <select
                          value={assignBookingId}
                          onChange={(e) => setAssignBookingId(e.target.value)}
                          className="flex-1 min-w-0 px-2.5 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A]"
                        >
                          {waitingBookings.map((b) => (
                            <option key={b.bookingId} value={b.bookingId}>
                              {b.guestName} ({b.requestedType})
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={busyAction !== null || !assignBookingId}
                          onClick={() =>
                            runAction('assign', () =>
                              onAssign(assignBookingId, selectedRoom.room)
                            )
                          }
                          className="px-3 py-1.5 text-xs font-medium bg-[#16A34A] text-white rounded-md hover:bg-[#15803D] disabled:opacity-40 cursor-pointer whitespace-nowrap"
                        >
                          Assign
                        </button>
                      </div>
                    </div>
                  )}

                <div className="pt-3 space-y-2 border-t border-[#E2E8F0]">
                  <input
                    type="text"
                    value={restrictReason}
                    onChange={(e) => setRestrictReason(e.target.value)}
                    placeholder="Hold reason"
                    className="w-full px-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] focus:outline-none focus:border-[#0F4C81]"
                  />
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() =>
                      runAction('restrict', () =>
                        onToggleRestrict(
                          selectedRoom.room,
                          !selectedRoom.noticeRestricted,
                          restrictReason.trim() || undefined
                        )
                      )
                    }
                    className="w-full px-3 py-1.5 text-xs font-medium border border-[#E2E8F0] rounded-md text-[#475569] hover:bg-[#F8FAFC] cursor-pointer"
                  >
                    {selectedRoom.noticeRestricted ? 'Release hold' : 'Hold room'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Waiting Arrivals Table */}
      {waitingBookings.length > 0 && (
        <div className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[#E2E8F0] flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#0F172A]">Waiting arrivals</h3>
            <span className="text-xs font-mono tabular-nums text-[#64748B]">
              {waitingBookings.length}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#F8FAFC] border-b border-[#E2E8F0] text-[#64748B]">
                <tr>
                  <th className="text-left font-medium px-5 py-2.5">Guest</th>
                  <th className="text-left font-medium px-4 py-2.5">Room type</th>
                  <th className="text-left font-medium px-4 py-2.5">Requests</th>
                  <th className="text-right font-medium px-5 py-2.5">Due</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {waitingBookings.map((b) => {
                  const rem = diffHotelMinutes(hotelTime, b.waitDeadline);
                  return (
                    <tr key={b.bookingId} className="hover:bg-[#F8FAFC]">
                      <td className="px-5 py-2.5">
                        <span className="font-medium text-[#0F172A]">{b.guestName}</span>
                        <span className="ml-2 font-mono text-[11px] text-[#64748B]">
                          {b.bookingId}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 capitalize text-[#475569]">
                        {b.requestedType} · {b.partySize}
                      </td>
                      <td className="px-4 py-2.5 text-[#475569]">
                        {b.requirements.stepFreeRequired && (
                          <span className="text-[#DC2626] font-medium">Step-free · </span>
                        )}
                        {b.requirements.notes.length > 0
                          ? b.requirements.notes.join(' · ')
                          : b.comment || '—'}
                      </td>
                      <td
                        className={`px-5 py-2.5 text-right font-mono tabular-nums ${
                          rem !== null && rem <= 10
                            ? 'text-[#DC2626] font-semibold'
                            : 'text-[#D97706]'
                        }`}
                      >
                        {formatHotelClockShort(b.waitDeadline)} · {formatRemainingMinutes(rem)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
