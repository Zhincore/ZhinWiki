import { useDirection } from '@nibleaf/design-system/components/ui/direction';
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from '@nibleaf/design-system/components/ui/sidebar';
import type { MessageKey } from '@nibleaf/i18n';
import { useLocale } from '@nibleaf/i18n/react';
import { Link, useRouterState } from '@tanstack/react-router';
import { BarChart3, GitPullRequest, History, LayoutDashboard, type LucideIcon, PenLine, Settings as SettingsIcon } from 'lucide-react';
import { SidebarAccountFooter } from '@/components/app/sidebar-account-footer';
import { SiteSwitcher } from '@/components/app/site-switcher';
import { useProject } from '@/hooks/api';

type NavItem = { labelKey: MessageKey; to: string; icon: LucideIcon; isActive: boolean; contributor?: boolean };

/** Per-site sidebar: site switcher, the site's sections, and the account footer. */
export function ProjectSidebar({ projectId }: { projectId: string }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { t } = useLocale();
  const direction = useDirection();
  const { setOpenMobile } = useSidebar();
  const { data: project } = useProject(projectId);
  const contributor = project?.viewerRole === 'contributor';

  const base = `/app/projects/${projectId}`;
  const nav: NavItem[] = [
    { labelKey: 'project.overview', to: '/app/projects/$projectId', icon: LayoutDashboard, isActive: pathname === base },
    {
      labelKey: 'project.editor',
      to: '/app/projects/$projectId/editor',
      icon: PenLine,
      isActive: pathname.startsWith(`${base}/editor`),
      contributor: true,
    },
    {
      labelKey: 'changeRequest.title',
      to: '/app/projects/$projectId/changes',
      icon: GitPullRequest,
      isActive: pathname.startsWith(`${base}/changes`),
      contributor: true,
    },
    {
      labelKey: 'changeRequest.history.title',
      to: '/app/projects/$projectId/history',
      icon: History,
      isActive: pathname.startsWith(`${base}/history`),
      contributor: true,
    },
    { labelKey: 'project.analytics', to: '/app/projects/$projectId/analytics', icon: BarChart3, isActive: pathname.startsWith(`${base}/analytics`) },
    { labelKey: 'project.settings', to: '/app/projects/$projectId/settings', icon: SettingsIcon, isActive: pathname.startsWith(`${base}/settings`) },
  ];

  return (
    <Sidebar collapsible="icon" side={direction === 'rtl' ? 'right' : 'left'} variant="inset">
      <SidebarHeader>
        <SiteSwitcher projectId={projectId} />
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu>
            {nav
              .filter((item) => !contributor || item.contributor)
              .map((item) => (
                <SidebarMenuItem key={item.labelKey}>
                  <SidebarMenuButton
                    onClick={() => setOpenMobile(false)}
                    isActive={item.isActive}
                    render={<Link params={{ projectId }} to={item.to} />}
                    className="group-data-[collapsible=icon]:justify-center"
                    size="lg"
                    tooltip={t(item.labelKey)}
                  >
                    <item.icon className="size-5" />
                    <span className="group-data-[collapsible=icon]:hidden">{t(item.labelKey)}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>

      <SidebarAccountFooter />
      <SidebarRail />
    </Sidebar>
  );
}
