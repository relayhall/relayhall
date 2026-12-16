import { Server } from 'lucide-react';
import { KnowledgeSourceRegistrationPanel } from '../components/services/KnowledgeSourceRegistrationPanel';
import { GatewayBorderPanel } from '../components/services/GatewayBorderPanel';
import { PublishedServiceDescriptorsPanel } from '../components/services/PublishedServiceDescriptorsPanel';
import { ConnectorDeviceInventoryPanel } from '../components/services/ConnectorDeviceInventoryPanel';
import { ConnectorSelectabilitySwitchPanel } from '../components/services/ConnectorSelectabilitySwitchPanel';
import { ExecutionChoicesSwitchPanel } from '../components/services/ExecutionChoicesSwitchPanel';
import { HelpTip } from '../components/ui/HelpTip';
import './AdministrationPages.css';

/**
 * ADMINISTRATION > SERVICES (card 08792425, member N6; design `5.2` restructure).
 * Primary tier shows active knowledge sources and bundle registration. Advanced
 * platform enforcement switches and gateway border management sit in collapsible
 * disclosure panels below without removing any existing control.
 */
export function ServicesPage() {
  return <div className="admin-page">
    <header className="admin-page-header">
      <Server size={24} aria-hidden="true" />
      <h1>Services</h1>
    </header>
    <p className="admin-page-intro">
      Services the board talks to. Register knowledge sources and review active registrations first; open
      advanced sections below for platform enforcement switches and gateway border bindings.
    </p>
    <div className="admin-page-panel">
      <div className="admin-page-section-head">
        <span className="admin-page-disclosure-meta">Active knowledge sources &amp; installer bundles</span>
        <HelpTip
          label="Help: Knowledge source registration"
          title="Knowledge source registration"
          docPath="/docs/services#registering-a-knowledge-source-from-an-installer-bundle"
        >
          Upload or paste a knowledge installer bundle, confirm its SHA-256 certificate fingerprint, then
          hand the return bundle back to the installer.
        </HelpTip>
      </div>
      <KnowledgeSourceRegistrationPanel />
      <PublishedServiceDescriptorsPanel />
      <ConnectorDeviceInventoryPanel />

      <details className="admin-page-disclosure" data-testid="services-advanced-switches">
        <summary className="admin-page-disclosure-summary">
          <span className="admin-page-disclosure-title">Platform enforcement switches</span>
          <span className="admin-page-disclosure-meta">Connector selectability &amp; execution choice gates</span>
        </summary>
        <div className="admin-page-disclosure-body">
          <div className="admin-page-section-head">
            <span className="admin-page-disclosure-meta">
              Global switches affect task assignment and connector eligibility across the workspace.
            </span>
            <HelpTip
              label="Help: Platform enforcement switches"
              title="Platform enforcement switches"
              docPath="/docs/services#enforcement-switches"
            >
              Connector selectability and execution choice enforcement apply workspace-wide after preflight
              review and step-up confirmation.
            </HelpTip>
          </div>
          <ConnectorSelectabilitySwitchPanel />
          <ExecutionChoicesSwitchPanel />
        </div>
      </details>

      <details className="admin-page-disclosure" data-testid="services-advanced-gateway">
        <summary className="admin-page-disclosure-summary">
          <span className="admin-page-disclosure-title">Gateway borders, venues &amp; platform links</span>
          <span className="admin-page-disclosure-meta">Workspace installations, channel clearances &amp; dead letters</span>
        </summary>
        <div className="admin-page-disclosure-body">
          <div className="admin-page-section-head">
            <span className="admin-page-disclosure-meta">
              Advanced bridge bindings, broker audiences, and delivery diagnostics.
            </span>
            <HelpTip
              label="Help: Gateway borders"
              title="Gateway borders & venues"
              docPath="/docs/gateway-border"
            >
              Inspect external chat workspace installations, per-venue clearance scopes, platform identity links,
              and outbound dead-letter recovery.
            </HelpTip>
          </div>
          <GatewayBorderPanel />
        </div>
      </details>
    </div>
  </div>;
}
