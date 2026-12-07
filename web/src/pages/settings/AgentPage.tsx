import { AgentPermissionsSection } from './AgentPermissionsSection';
import { AgentSection } from './AgentSection';

export function AgentPage() {
  return (
    <div className="min-w-0 space-y-6">
      <AgentSection />
      <AgentPermissionsSection />
    </div>
  );
}
