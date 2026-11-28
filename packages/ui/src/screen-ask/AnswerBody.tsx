import type { Message } from "@psyche/protocol";
import { type ReactElement, useMemo } from "react";
import { Markdown } from "../blocks/Markdown.tsx";
import { MessageBlocks } from "../blocks/MessageBlocks.tsx";
import { indexThreadBlocks, ThreadBlocksProvider } from "../blocks/thread-blocks.tsx";

/**
 * The body of a screen-ask answer: its message blocks and the text still streaming in. A separate
 * module so `ScreenAskView` can load it on the first answer instead of at window start.
 */
export default function AnswerBody({
  messages,
  streamed,
}: {
  messages: readonly Message[];
  streamed: string;
}): ReactElement {
  const index = useMemo(() => indexThreadBlocks(messages), [messages]);
  return (
    <>
      <ThreadBlocksProvider index={index}>
        {messages.map((m) => (
          <MessageBlocks key={m.id} message={m} />
        ))}
      </ThreadBlocksProvider>
      {streamed !== "" ? <Markdown streaming>{streamed}</Markdown> : null}
    </>
  );
}
