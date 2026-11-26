import React, { useContext, useState, useEffect, useRef } from 'react';
import { useLocation, Link } from 'react-router-dom';
import { AuthContext } from '../context/AuthContext';
import { getSocket } from '../services/socket';
import api from '../services/api';
import {
  Bell,
  ChevronRight,
  LogOut,
  Menu,
  ShieldAlert,
} from 'lucide-react';
import { format } from 'date-fns';
import clsx from 'clsx';

const pageMeta = {
  '/': { title: 'Overview', desc: 'Network health and activity' },
  '/devices': { title: 'Devices', desc: 'Monitor enrolled devices' },
  '/subnets': { title: 'Subnets', desc: 'Manage approved networks' },
  '/collectors': { title: 'Site collectors', desc: 'Manage remote collectors' },
  '/network-map': { title: 'Topology', desc: 'View network devices' },
  '/performance': { title: 'Performance', desc: 'Latency and availability trends' },
  '/traffic': { title: 'Traffic', desc: 'Interface throughput' },
  '/alerts': { title: 'Alerts', desc: 'Review active incidents' },
  '/reports': { title: 'Reports', desc: 'Export monitoring data' },
  '/settings': { title: 'Settings', desc: 'Configure monitoring and access' },
};

const Header = ({ onToggleMobileMenu }) => {
  const { user, logout } = useContext(AuthContext);
  const location = useLocation();
  const [alerts, setAlerts] = useState([]);
  const [isAlertOpen, setIsAlertOpen] = useState(false);
  const dropdownRef = useRef(null);

  const currentPath = location.pathname.startsWith('/devices/') ? '/devices' : location.pathname;
  const currentMeta = pageMeta[currentPath] || { title: 'Network monitoring', desc: 'Network health and activity' };

  useEffect(() => {
    api.get('/alerts')
      .then(res => {
        setAlerts(res.data.slice(0, 8));
      })
      .catch(() => {});

    const socket = getSocket();
    const handleNewAlert = (newAlert) => {
      setAlerts(prev => [newAlert, ...prev].slice(0, 8));
    };
    if (socket) {
      socket.on('newAlert', handleNewAlert);
    }

    return () => {
      if (socket) socket.off('newAlert', handleNewAlert);
    };
  }, []);

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setIsAlertOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const activeAlerts = alerts.filter(a => a.status === 'ACTIVE');

  return (
    <header className="relative z-30 flex h-[4.25rem] shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4 sm:px-6 lg:px-8">
      {/* Left side: Mobile Toggle & Page Title */}
      <div className="flex min-w-0 items-center gap-3">
        <button
          onClick={onToggleMobileMenu}
          className="rounded-lg border border-slate-200 p-2 text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 md:hidden"
          aria-label="Open navigation"
        >
          <Menu className="h-5 w-5" />
        </button>

        <div className="min-w-0">
          <h1 className="truncate text-base font-semibold tracking-tight text-slate-900 sm:text-lg">
            {currentMeta.title}
          </h1>
          <p className="hidden truncate text-xs text-slate-500 sm:block">
            {currentMeta.desc}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2 sm:gap-3">
        {/* Notifications Popover */}
        <div className="relative" ref={dropdownRef}>
          <button 
            onClick={() => setIsAlertOpen(prev => !prev)}
            className="relative rounded-lg border border-slate-200 p-2 text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700"
            aria-label={`Notifications${activeAlerts.length ? `, ${activeAlerts.length} active` : ''}`}
            aria-expanded={isAlertOpen}
            aria-haspopup="true"
          >
            <Bell className="h-[18px] w-[18px]" />
            {activeAlerts.length > 0 && (
              <span className="absolute -right-1 -top-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-semibold text-white">
                {activeAlerts.length > 9 ? '9+' : activeAlerts.length}
              </span>
            )}
          </button>

          {/* Dropdown Menu */}
          {isAlertOpen && (
            <div className="absolute right-0 z-50 mt-2 w-[min(22rem,calc(100vw-2rem))] space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xl">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div className="flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4 text-sky-600" />
                  <span className="text-sm font-semibold text-slate-900">Notifications</span>
                </div>
                <Link 
                  to="/alerts" 
                  onClick={() => setIsAlertOpen(false)}
                  className="flex items-center gap-1 text-xs font-semibold text-sky-700 hover:text-sky-900"
                >
                  View all <ChevronRight className="h-3 w-3" />
                </Link>
              </div>

              <div className="max-h-72 overflow-y-auto space-y-2 pr-1">
                {alerts.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400">
                    No recent alerts.
                  </div>
                ) : (
                  alerts.slice(0, 5).map(alert => (
                    <div 
                      key={alert._id} 
                      className={clsx(
                        "p-2.5 rounded-xl border text-xs transition-colors",
                        alert.severity === 'CRITICAL' ? "bg-rose-50 border-rose-200 text-rose-900" :
                        alert.severity === 'HIGH' ? "bg-amber-50 border-amber-200 text-amber-900" :
                        "bg-slate-50 border-slate-200 text-slate-800"
                      )}
                    >
                      <div className="flex items-center justify-between font-bold mb-1">
                        <span className="uppercase tracking-wider text-[10px] flex items-center gap-1.5">
                          <span className={clsx(
                            "w-1.5 h-1.5 rounded-full",
                            alert.severity === 'CRITICAL' ? "bg-rose-500" :
                            alert.severity === 'HIGH' ? "bg-amber-500" : "bg-sky-500"
                          )} />
                          {alert.severity}
                        </span>
                        <span className="text-[10px] text-slate-400 font-mono">
                          {format(new Date(alert.createdAt), 'HH:mm:ss')}
                        </span>
                      </div>
                      <p className="font-semibold text-slate-900">{alert.message}</p>
                      <p className="text-[10px] text-slate-500 mt-0.5">{alert.device?.name || 'Gateway'}</p>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {/* User Profile */}
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-sky-100 text-xs font-semibold text-sky-800">
              {user?.name ? user.name.slice(0, 2).toUpperCase() : 'U'}
            </div>
            <div className="hidden text-left md:block">
              <p className="max-w-32 truncate text-xs font-semibold leading-none text-slate-900">{user?.name || 'User'}</p>
              <p className="mt-1 text-[10px] capitalize leading-none text-slate-500">{user?.role || 'viewer'}</p>
            </div>
          </div>

          {/* Logout Button */}
          <button
            onClick={logout}
            title="Sign Out"
            className="rounded-lg border border-slate-200 p-2 text-slate-500 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-600"
            aria-label="Logout"
          >
            <LogOut className="h-[18px] w-[18px]" />
          </button>
        </div>

      </div>
    </header>
  );
};

export default Header;
