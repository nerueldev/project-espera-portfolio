import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Swords, Users, User, Workflow, type LucideIcon } from 'lucide-react';
import type { RoomMode } from '@espera/shared';
import { agentsApi, errorText, type Room } from '../services/agents.js';
import { parseServerTime } from '../services/time.js';

export const MODE_META: Record<RoomMode, { label: string; icon: LucideIcon; desc: string }> = {
  direct: { label: '1:1', icon: User, desc: 'AI 하나와 개인 대화. 여기서 생긴 기억은 그 AI 전용입니다.' },
  group: { label: '그룹', icon: Users, desc: '여러 AI와 함께. @멘션으로 답할 AI를 고르고 순차·동시 답변을 고릅니다.' },
  debate: { label: '토론', icon: Swords, desc: '주제를 던지면 AI끼리 정해진 턴만큼 주고받습니다.' },
  orchestrate: { label: '지휘', icon: Workflow, desc: '지휘자 AI가 일을 나눠 맡기고(대화·실제 작업) 결과를 모아 보고합니다.' },
};

interface RoomsValue {
  rooms: Room[];
  loaded: boolean;
  error: string | null;
  reload: () => Promise<void>;
  upsert: (room: Room) => void;
  remove: (id: string) => void;
}

const RoomsContext = createContext<RoomsValue | null>(null);

export function RoomsProvider({ children }: { children: React.ReactNode }) {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try { setRooms((await agentsApi.rooms()).rooms); setError(null); }
    catch (e) { setError(errorText(e, '대화 목록을 불러오지 못했습니다.')); }
    finally { setLoaded(true); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  const value = useMemo<RoomsValue>(() => ({
    rooms, loaded, error, reload,
    upsert: (room) => setRooms((list) => [room, ...list.filter((r) => r.id !== room.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))),
    remove: (id) => setRooms((list) => list.filter((r) => r.id !== id)),
  }), [rooms, loaded, error, reload]);
  return <RoomsContext.Provider value={value}>{children}</RoomsContext.Provider>;
}

export function useRooms(): RoomsValue {
  const value = useContext(RoomsContext);
  if (!value) throw new Error('useRooms outside RoomsProvider');
  return value;
}

/** "오늘 14:02", "어제", "3일 전", "11월 2일" */
export function roomTime(value: string): string {
  const time = parseServerTime(value);
  const now = new Date();
  const days = Math.floor((new Date(now.toDateString()).getTime() - new Date(time.toDateString()).getTime()) / 86_400_000);
  if (days <= 0) return time.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (days === 1) return '어제';
  if (days < 7) return `${days}일 전`;
  return time.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric' });
}
