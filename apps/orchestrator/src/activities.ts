import { PostActivity } from '@gitroom/orchestrator/activities/post.activity';
import { AutopostActivity } from '@gitroom/orchestrator/activities/autopost.activity';
import { EmailActivity } from '@gitroom/orchestrator/activities/email.activity';
import { IntegrationsActivity } from '@gitroom/orchestrator/activities/integrations.activity';
import { VideoActivity } from '@gitroom/orchestrator/activities/video.activity';
import { MediaActivity } from '@gitroom/orchestrator/activities/media.activity';
import { ClippingActivity } from '@gitroom/orchestrator/activities/clipping.activity';
import { AutomationActivity } from '@gitroom/orchestrator/activities/automation.activity';
import { OrganizationActivity } from '@gitroom/orchestrator/activities/organization.activity';

export const activities = [
  OrganizationActivity,
  PostActivity,
  AutopostActivity,
  EmailActivity,
  IntegrationsActivity,
  VideoActivity,
  MediaActivity,
  ClippingActivity,
  AutomationActivity,
];
