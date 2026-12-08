import { useState } from "react";
import { NativeSelect, NativeSelectOption } from "@/components/primitives/native-select.tsx";
import { InlineAlert } from "../InlineAlert.tsx";
import { UiFrame } from "./shared.tsx";
import type { BoardProps } from "./types.ts";

/** Column board grouping items by columnId; supports zero-LLM column moves when bound in Space mode. */
export function BoardView({ props }: { props: BoardProps }) {
  const [movingId, setMovingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canMove = !!props.itemsPath && !!props.interactive && !!props.onMove && props.columns.length > 1;

  async function moveItem(itemId: string, itemIndex: number, nextColumnId: string) {
    if (!props.onMove || itemIndex < 0) return;
    setMovingId(itemId);
    setError(null);
    try {
      await props.onMove(itemIndex, nextColumnId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not move item.");
    } finally {
      setMovingId(null);
    }
  }

  return (
    <UiFrame kind="board" title={props.title}>
      <div className="srf-board">
        {props.columns.map((col) => {
          const cards = props.items.map((item, idx) => ({ item, idx })).filter(({ item }) => item.columnId === col.id);
          return (
            <section key={col.id} className="srf-board-col" aria-label={col.title}>
              <header className="srf-board-col-head">
                <span className="srf-board-col-title">{col.title}</span>
                <span className="srf-board-count">{cards.length}</span>
              </header>
              <div className="srf-board-cards">
                {cards.length === 0 ? (
                  <p className="srf-board-empty">Empty</p>
                ) : (
                  cards.map(({ item, idx }) => (
                    <article key={item.id} className="srf-board-card">
                      <div className="srf-board-card-top">
                        <span className="srf-board-card-title">{item.title}</span>
                        {item.badge ? <span className="srf-board-badge">{item.badge}</span> : null}
                      </div>
                      {item.subtitle ? <p className="srf-board-card-sub">{item.subtitle}</p> : null}
                      {canMove ? (
                        <NativeSelect
                          size="sm"
                          aria-label={`Move ${item.title} to column`}
                          className="srf-board-move w-full"
                          value={item.columnId}
                          disabled={movingId === item.id}
                          onChange={(ev) => {
                            if (ev.target.value !== item.columnId) {
                              void moveItem(item.id, idx, ev.target.value);
                            }
                          }}
                        >
                          {props.columns.map((target) => (
                            <NativeSelectOption key={target.id} value={target.id}>
                              {target.title}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      ) : null}
                    </article>
                  ))
                )}
              </div>
            </section>
          );
        })}
      </div>
      {error ? <InlineAlert className="mt-2">{error}</InlineAlert> : null}
    </UiFrame>
  );
}
