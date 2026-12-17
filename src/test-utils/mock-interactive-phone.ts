import { IInteractivePhone } from "@concord-consortium/interactive-api-host";

// An interactive's phone for the host managers: records what the host posts, and lets a test send the
// interactive's messages.
export class MockInteractivePhone implements IInteractivePhone {
  public posts: Array<{ message: string; content: any }> = [];
  private listeners: Record<string, (content?: any) => void> = {};
  public post(message: string, content?: any) { this.posts.push({ message, content }); }
  public addListener(message: string, callback: (content?: any) => void) { this.listeners[message] = callback; }
  public removeListener(message: string) { delete this.listeners[message]; }
  public fakeMessage(message: string, content?: any) { this.listeners[message]?.(content); }
  public postsOf(message: string) { return this.posts.filter(p => p.message === message); }
}
