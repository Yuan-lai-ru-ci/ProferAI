import * as React from 'react'
import { ChatView } from './ChatView'

export function SideChatView({ conversationId }: { conversationId: string }): React.ReactElement {
  return <ChatView key={conversationId} conversationId={conversationId} sideChat />
}
