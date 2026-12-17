// Sidebar card for a multi-bot group chat with collage avatar, inline rename, and context menu.

import { useEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { addressedBotWords } from '../../shared/bot-quiet-result.js';
import {
  botsStore,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import type { BotGroupRecord, BotRecord } from '../store/rpc';
import { BotGroupAvatar } from './BotAvatar';
import type { SearchTextSegment } from './BotSidebarCard';
import { IconEdit, IconEye, IconEyeOff, IconMoreHorizontal, IconTrash, IconUsers } from './Icons';
import { AccessibleMenu, SplitRow } from './Primitives';
import { formatBotRelativeTime, isImeComposing, stripMarkdownPreview } from './bot-ui-helpers';

export interface BotGroupSidebarCardProps {
  group: BotGroupRecord;
  botsById: Map<string, BotRecord>;
  now: number;
  nameSegments?: SearchTextSegment[] | null;
}

export function GroupContextMenu({
  group,
  position,
  triggerRef,
  contextTriggerRef,
  onClose,
  onStartRename,
}: {
  group: BotGroupRecord;
  position: { x: number; y: number };
  triggerRef?: RefObject<HTMLElement | null>;
  contextTriggerRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onStartRename: () => void;
}) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';

  if (typeof document === 'undefined') {
    return null;
  }

  const left = Math.max(8, Math.min(position.x, window.innerWidth - 205));
  const top = Math.max(8, Math.min(position.y, window.innerHeight - 200));

  return (
    <AccessibleMenu
      open
      onClose={onClose}
      ariaLabel={zh ? `${group.name} 群操作菜单` : `${group.name} actions`}
      triggerRef={triggerRef}
      contextTriggerRef={contextTriggerRef ?? triggerRef}
      style={{ left, top }}
    >
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        onClick={() => {
          onClose();
          onStartRename();
        }}
      >
        <IconEdit size={14} />
        <span>{tr('bots.row.rename', 'Rename')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        onClick={() => {
          onClose();
          botsStore.openModal({ kind: 'group', groupId: group.id });
        }}
      >
        <IconUsers size={14} />
        <span>{tr('bots.groups.manageMembers', 'Manage members…')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        onClick={() => {
          onClose();
          void botsStore.updateGroup(group.id, { unread: !group.unread });
        }}
      >
        {group.unread ? <IconEye size={14} /> : <IconEyeOff size={14} />}
        <span>{group.unread ? tr('bots.row.markRead', 'Mark Read') : tr('bots.row.markUnread', 'Mark Unread')}</span>
      </button>
      <div className="dsh-bots-menu-sep" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="dsh-bots-menu-item"
        data-danger="true"
        onClick={() => {
          onClose();
          botsStore.openModal({ kind: 'confirm-delete-group', groupId: group.id });
        }}
      >
        <IconTrash size={14} />
        <span>{tr('bots.groups.delete', 'Delete group…')}</span>
      </button>
    </AccessibleMenu>
  );
}

export function BotGroupSidebarCard({
  group,
  botsById,
  now,
  nameSegments,
}: BotGroupSidebarCardProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const activeGroupId = useBotsState((state) => state.activeGroupId);

  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState(group.name);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const primaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setRenameText(group.name);
  }, [group.name]);

  const memberBots = useMemo(
    () => (group.members ?? []).map((m) => botsById.get(m.botId)).filter(Boolean) as BotRecord[],
    [botsById, group.members],
  );

  const subtitle = useMemo(() => {
    const cleaned = group.lastMessageText ? stripMarkdownPreview(addressedBotWords(group.lastMessageText) ?? '', 120) : '';
    if (cleaned) {
      return group.lastMessageAuthor
        ? `${group.lastMessageAuthor}: ${cleaned}`
        : cleaned;
    }
    return memberBots.map((bot) => bot.name).join(', ');
  }, [group.lastMessageAuthor, group.lastMessageText, memberBots]);

  const commitRename = () => {
    const trimmed = renameText.trim();
    setRenaming(false);
    if (trimmed && trimmed !== group.name) {
      void botsStore.updateGroup(group.id, { name: trimmed.slice(0, 64) });
    } else {
      setRenameText(group.name);
    }
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    menuTriggerRef.current = primaryBtnRef.current ?? cardRef.current;
    setMenuPos({ x: event.clientX, y: event.clientY });
  };

  const timeText = formatBotRelativeTime(group.lastActiveAt ?? group.updatedAt ?? group.createdAt, now, locale);
  const isActive = activeGroupId === group.id;

  return (
    <div className="dsh-bots-card-wrap">
      <SplitRow
        ref={cardRef}
        className="dsh-bots-card"
        data-active={isActive ? 'true' : 'false'}
        data-unread={group.unread ? 'true' : 'false'}
        data-menu-open={menuPos ? 'true' : 'false'}
        primaryRef={primaryBtnRef}
        primaryInteractive={!renaming}
        primaryAriaCurrent={isActive ? 'page' : undefined}
        onPrimaryClick={() => {
          if (!renaming) {
            botsStore.openGroup(group.id);
          }
        }}
        onContextMenu={handleContextMenu}
        trailing={!renaming ? (
          <div className="dsh-bots-card-actions">
            <button
              ref={moreBtnRef}
              type="button"
              className="dsh-bots-icon-btn dsh-bots-icon-btn-sm dsh-bots-card-more-btn"
              aria-label={zh ? `${group.name} 更多操作` : `${group.name} actions`}
              aria-haspopup="menu"
              aria-expanded={Boolean(menuPos)}
              onClick={(e) => {
                e.stopPropagation();
                if (menuPos) {
                  setMenuPos(null);
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                menuTriggerRef.current = e.currentTarget;
                setMenuPos({ x: rect.left, y: rect.bottom + 4 });
              }}
            >
              <IconMoreHorizontal size={13} />
            </button>
          </div>
        ) : undefined}
      >
        <BotGroupAvatar members={memberBots} size={28} unread={group.unread} />

        <div className="dsh-bots-card-body">
          <div className="dsh-bots-card-top">
            {renaming ? (
              <input
                type="text"
                className="dsh-bots-inline-rename"
                value={renameText}
                maxLength={64}
                autoFocus
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setRenameText(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    e.preventDefault();
                    commitRename();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setRenameText(group.name);
                    setRenaming(false);
                  }
                }}
              />
            ) : (
              <span className="dsh-bots-card-name">
                {nameSegments ? (
                  nameSegments.map((seg, idx) =>
                    seg.marked ? (
                      <mark key={idx} className="dsh-bots-mark">{seg.text}</mark>
                    ) : (
                      <span key={idx}>{seg.text}</span>
                    ),
                  )
                ) : (
                  group.name
                )}
              </span>
            )}
            {!renaming && timeText && (
              <span className="dsh-bots-card-time">{timeText}</span>
            )}
          </div>
          <div className="dsh-bots-card-sub">
            <span className="dsh-bots-card-line">{subtitle}</span>
          </div>
        </div>
      </SplitRow>

      {menuPos && (
        <GroupContextMenu
          group={group}
          position={menuPos}
          triggerRef={menuTriggerRef}
          contextTriggerRef={cardRef}
          onClose={() => setMenuPos(null)}
          onStartRename={() => setRenaming(true)}
        />
      )}
    </div>
  );
}
