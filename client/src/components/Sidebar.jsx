import React, { useContext } from 'react';
import { NavLink } from 'react-router-dom';
import { 
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  ClipboardList,
  FileText,
  LayoutDashboard,
  Map,
  Network,
  Radio,
  Server,
  Settings,
  X
} from 'lucide-react';
import clsx from 'clsx';
import { AuthContext } from '../context/AuthContext';

const Sidebar = ({ mobileOpen, setMobileOpen }) => {
  const { user } = useContext(AuthContext);
  const navSections = [
    {
      title: 'Monitor',
      items: [
        { name: 'Overview', path: '/', icon: LayoutDashboard },
        { name: 'Devices', path: '/devices', icon: Server },
        { name: 'Subnets', path: '/subnets', icon: Network },
        { name: 'Topology', path: '/network-map', icon: Map },
      ]
    },
    {
      title: 'Analyze',
      items: [
        { name: 'Performance', path: '/performance', icon: Activity },
        { name: 'Traffic', path: '/traffic', icon: ArrowLeftRight },
        { name: 'Alerts', path: '/alerts', icon: AlertTriangle },
      ]
    },
    {
      title: 'Manage',
      items: [
        { name: 'Reports', path: '/reports', icon: FileText },
        { name: 'Settings', path: '/settings', icon: Settings },
        ...(user?.role === 'admin' ? [{ name: 'Audit logs', path: '/audit-logs', icon: ClipboardList }] : []),
      ]
    }
  ];

  const content = (
    <div className="flex h-full flex-col border-r border-slate-200 bg-white">
      {/* Brand Header */}
      <div className="flex h-[4.25rem] shrink-0 items-center justify-between border-b border-slate-200 px-5">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-700 text-white">
            <Radio className="h-[18px] w-[18px]" />
          </div>
          <div>
            <span className="text-base font-bold tracking-tight text-slate-900">PulseNet</span>
            <p className="text-[11px] text-slate-500">Network monitoring</p>
          </div>
        </div>

        {/* Close button for mobile */}
        {setMobileOpen && (
          <button 
            onClick={() => setMobileOpen(false)}
            className="rounded-lg p-2 text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 md:hidden"
            aria-label="Close navigation"
          >
            <X className="h-5 w-5" />
          </button>
        )}
      </div>

      {/* Nav Menu */}
      <nav aria-label="Main navigation" className="flex-1 space-y-5 overflow-y-auto px-3 py-5">
        {navSections.map((section) => (
          <div key={section.title} className="space-y-2">
            <h3 className="px-3 text-[11px] font-semibold text-slate-400">
              {section.title}
            </h3>
            <div className="space-y-0.5">
              {section.items.map((item) => (
                <NavLink
                  key={item.name}
                  to={item.path}
                  onClick={() => setMobileOpen && setMobileOpen(false)}
                  className={({ isActive }) =>
                    clsx(
                      'group flex items-center gap-3 rounded-lg px-3 py-2.5 text-[13px] font-medium transition-colors',
                      isActive
                        ? 'bg-sky-50 text-sky-800'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      <item.icon className={clsx(
                        'h-[17px] w-[17px] shrink-0 transition-colors',
                        isActive ? 'text-sky-700' : 'text-slate-400 group-hover:text-slate-600'
                      )} />
                      <span>{item.name}</span>
                    </>
                  )}
                </NavLink>
              ))}
            </div>
          </div>
        ))}
      </nav>

    </div>
  );

  return (
    <>
      {/* Desktop Persistent Sidebar */}
      <aside className="hidden h-full w-60 shrink-0 md:block">
        {content}
      </aside>

      {/* Mobile Drawer Overlay */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <button
            type="button"
            aria-label="Close navigation"
            className="fixed inset-0 cursor-default bg-slate-950/30"
            onClick={() => setMobileOpen(false)}
          />
          <div className="relative w-72 max-w-xs h-full z-10 shadow-2xl">
            {content}
          </div>
        </div>
      )}
    </>
  );
};

export default Sidebar;
