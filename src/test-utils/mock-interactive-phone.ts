import { IInteractivePhone } from "@concord-consortium/interactive-api-host";

// An interactive's phone for the host managers: records what the host posts, and lets a test send the
// interactive's messages.
export class MockInteractivePhone implements IInteractivePhone {
  public posts: Array<{ message: string; content: any }> = [];
  private listeners: Record<string, (content?: any) => void> = {};
  // Messages whose post throws, as a phone's post does for content that cannot be cloned.
  public failing = new Set<string>();
  public post(message: string, content?: any) {
    if (this.failing.has(message)) throw new Error(`${message} could not be cloned`);
    this.posts.push({ message, content });
  }
  public addListener(message: string, callback: (content?: any) => void) { this.listeners[message] = callback; }
  public removeListener(message: string) { delete this.listeners[message]; }
  public fakeMessage(message: string, content?: any) { this.listeners[message]?.(content); }
  public postsOf(message: string) { return this.posts.filter(p => p.message === message); }
}
