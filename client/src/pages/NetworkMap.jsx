import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  Controls,
  MiniMap,
  Panel,
  ReactFlow,
  useNodesState,
  useReactFlow,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  Activity,
  ArrowUpRight,
  CircleHelp,
  Monitor,
  Network,
  Printer,
  RefreshCw,
  Router,
  Search,
  Server,
  Wifi,
} from 'lucide-react';
import clsx from 'clsx';
import { useNavigate } from 'react-router-dom';
import api from '../services/api';
import { createTopologyNodes, filterTopologyNodes } from '../services/networkMapTopology';

const STATUS_STYLES = {
  UP: {
    label: 'Online',
    badge: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    dot: 'bg-emerald-500',
    border: 'border-emerald-200 hover:border-emerald-400',
    icon: 'border-emerald-100 bg-emerald-50 text-emerald-700',
  },
  DOWN: {
    label: 'Offline',
    badge: 'border-rose-200 bg-rose-50 text-rose-700',
    dot: 'bg-rose-500',
    border: 'border-rose-200 hover:border-rose-400',
    icon: 'border-rose-100 bg-rose-50 text-rose-700',
  },
  UNKNOWN: {
    label: 'Unknown',
    badge: 'border-amber-200 bg-amber-50 text-amber-700',
    dot: 'bg-amber-500',
    border: 'border-amber-200 hover:border-amber-400',
    icon: 'border-amber-100 bg-amber-50 text-amber-700',
  },
};

const normalizeStatus = (status) => (
  Object.prototype.hasOwnProperty.call(STATUS_STYLES, status) ? status : 'UNKNOWN'
);

const DeviceTypeIcon = ({ type, className }) => {
  const normalizedType = (type || '').toLowerCase();
  if (
    normalizedType.includes('router')
    || normalizedType.includes('switch')
    || normalizedType.includes('gateway')
    || normalizedType.includes('firewall')
  ) {
    return <Router className={className} />;
  }
  if (normalizedType.includes('server')) return <Server className={className} />;
  if (normalizedType.includes('printer')) return <Printer className={className} />;
  if (['pc', 'computer', 'desktop', 'laptop', 'workstation'].some((part) => normalizedType.includes(part))) {
    return <Monitor className={className} />;
  }
  if (normalizedType.includes('wireless') || normalizedType.includes('access point')) {
    return <Wifi className={className} />;
  }
  return <Network className={className} />;
};

const CustomNode = ({ data }) => {
  if (data.kind === 'subnet') {
    return (
      <div
        className="flex items-center justify-between gap-4 rounded-2xl border border-sky-200 bg-sky-50/95 px-5 py-3 shadow-sm"
        style={{ width: data.groupWidth }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-700 text-white">
            <Network className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h3 className="truncate text-sm font-bold text-slate-900">{data.label}</h3>
            <p className="truncate font-mono text-xs text-slate-500">
              {data.cidr || 'Subnet CIDR unavailable'}
            </p>
          </div>
        </div>
        <span className="shrink-0 rounded-full border border-sky-200 bg-white px-3 py-1 text-xs font-semibold text-sky-800">
          {data.deviceCount} {data.deviceCount === 1 ? 'device' : 'devices'}
        </span>
      </div>
    );
  }

  if (data.kind === 'gateway') {
    return (
      <div className="w-[220px] overflow-hidden rounded-2xl border border-violet-200 bg-white shadow-sm">
        <div className="flex items-center gap-3 p-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-violet-100 bg-violet-50 text-violet-700">
            <Router className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h3 className="truncate text-sm font-bold text-slate-900">{data.label}</h3>
            <p className="mt-1 truncate font-mono text-xs text-slate-500">
              {data.ip || 'Not identified'}
            </p>
          </div>
        </div>
        <div className="border-t border-slate-100 bg-slate-50/80 px-4 py-2.5 text-[11px] font-medium text-slate-600">
          {data.gatewayKnown ? 'Recorded gateway' : 'Gateway not reported'}
        </div>
      </div>
    );
  }

  const status = normalizeStatus(data.status);
  const statusStyle = STATUS_STYLES[status];

  return (
    <div className={clsx(
      'group w-[220px] overflow-hidden rounded-2xl border bg-white shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-lg',
      statusStyle.border,
    )}>
      <div className="flex items-start justify-between gap-3 p-4">
        <div className={clsx('flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border', statusStyle.icon)}>
          <DeviceTypeIcon type={data.isDefaultGateway ? 'gateway' : data.type} className="h-5 w-5" />
        </div>
        <span className={clsx('inline-flex items-center gap-1.5 rounded-full border px-2 py-1 text-[10px] font-bold uppercase tracking-wide', statusStyle.badge)}>
          <span className={clsx('h-1.5 w-1.5 rounded-full', statusStyle.dot)} />
          {statusStyle.label}
        </span>
      </div>

      <div className="px-4 pb-3">
        <h3 className="truncate text-sm font-bold text-slate-900 group-hover:text-sky-800" title={data.label}>
          {data.label || 'Unnamed device'}
        </h3>
        <p className="mt-1 truncate font-mono text-xs text-slate-500" title={data.ip}>
          {data.ip || 'IP address unavailable'}
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/80 px-4 py-2.5">
        <span className="truncate text-[11px] font-medium capitalize text-slate-600">
          {data.isDefaultGateway ? 'Default gateway' : data.type || 'Device'}
        </span>
        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-slate-400 transition-colors group-hover:text-sky-700" />
      </div>
    </div>
  );
};

const SubnetFrameNode = () => (
  <div className="pointer-events-none h-full w-full rounded-[28px] border border-slate-200 bg-white/70 shadow-sm" />
);

const nodeTypes = { custom: CustomNode, subnetFrame: SubnetFrameNode };

const getTopologyNodes = async () => {
  const [{ data: devices }, { data: subnets }] = await Promise.all([
    api.get('/devices'),
    api.get('/subnets'),
  ]);
  return createTopologyNodes(devices, subnets);
};

const getTopologyError = (requestError) => (
  requestError.response?.data?.message || 'Unable to load network topology. Try refreshing the map.'
);

const FitViewButton = ({ nodes }) => {
  const { fitView } = useReactFlow();

  return (
    <button
      type="button"
      onClick={() => fitView({ nodes, padding: 0.18, duration: 250 })}
      disabled={nodes.length === 0}
      className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 shadow-sm transition hover:border-sky-200 hover:bg-sky-50 hover:text-sky-800 disabled:cursor-not-allowed disabled:opacity-50"
    >
      Fit map
    </button>
  );
};

const FitViewOnFilterChange = ({ nodes, isFiltered }) => {
  const { fitView } = useReactFlow();

  useEffect(() => {
    if (isFiltered && nodes.length > 0) fitView({ nodes, padding: 0.18, duration: 250 });
  }, [fitView, isFiltered, nodes]);

  return null;
};

const MetricCard = ({ icon: Icon, label, value, tone }) => (
  <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
    <div className={clsx('flex h-10 w-10 shrink-0 items-center justify-center rounded-xl', tone)}>
      <Icon className="h-5 w-5" />
    </div>
    <div className="min-w-0">
      <p className="text-xl font-bold leading-none text-slate-900">{value}</p>
      <p className="mt-1 truncate text-xs font-medium text-slate-500">{label}</p>
    </div>
  </div>
);

const NetworkMap = () => {
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [lastUpdated, setLastUpdated] = useState(null);
  const navigate = useNavigate();

  const fetchTopology = useCallback(async () => {
    setError('');
    setRefreshing(true);
    try {
      setNodes(await getTopologyNodes());
      setLastUpdated(new Date());
    } catch (requestError) {
      console.error('Failed to load topology', requestError);
      setError(getTopologyError(requestError));
    } finally {
      setRefreshing(false);
    }
  }, [setNodes]);

  useEffect(() => {
    let active = true;
    getTopologyNodes()
      .then((nextNodes) => {
        if (!active) return;
        setNodes(nextNodes);
        setLastUpdated(new Date());
      })
      .catch((requestError) => {
        console.error('Failed to load topology', requestError);
        if (active) setError(getTopologyError(requestError));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [setNodes]);

  const counts = useMemo(() => nodes.reduce((result, node) => {
    if (node.data.kind !== 'device') return result;
    const status = normalizeStatus(node.data.status);
    result[status] += 1;
    return result;
  }, { UP: 0, DOWN: 0, UNKNOWN: 0 }), [nodes]);

  const deviceCount = useMemo(
    () => nodes.filter((node) => node.data.kind === 'device').length,
    [nodes],
  );
  const visibleNodes = useMemo(
    () => filterTopologyNodes(nodes, query, statusFilter),
    [nodes, query, statusFilter],
  );
  const visibleDeviceCount = useMemo(
    () => visibleNodes.filter((node) => node.data.kind === 'device').length,
    [visibleNodes],
  );

  const onNodeClick = (_event, node) => {
    if (node.data.id) navigate(`/devices/${node.data.id}`);
  };

  return (
    <div className="flex min-h-[calc(100vh-8rem)] flex-col gap-5 pb-4">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-sky-700 text-white shadow-sm shadow-sky-900/20">
            <Network className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-2xl font-extrabold tracking-tight text-slate-900">Network topology</h1>
            <p className="mt-1 max-w-2xl text-sm text-slate-500">
              Explore monitored devices. Connections appear only when verified network evidence is available.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={fetchTopology}
          disabled={refreshing || loading}
          className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-semibold text-slate-700 shadow-sm transition hover:border-sky-200 hover:bg-sky-50 hover:text-sky-800 disabled:cursor-wait disabled:opacity-60"
        >
          <RefreshCw className={clsx('h-4 w-4', refreshing && 'animate-spin')} />
          {refreshing ? 'Refreshing' : 'Refresh'}
        </button>
      </header>

      <section aria-label="Device status summary" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard icon={Network} label="Total devices" value={nodes.length} tone="bg-sky-50 text-sky-700" />
        <MetricCard icon={Activity} label="Online" value={counts.UP} tone="bg-emerald-50 text-emerald-700" />
        <MetricCard icon={Router} label="Offline" value={counts.DOWN} tone="bg-rose-50 text-rose-700" />
        <MetricCard icon={CircleHelp} label="Unknown status" value={counts.UNKNOWN} tone="bg-amber-50 text-amber-700" />
      </section>

      <section className="flex min-h-[36rem] flex-1 flex-col overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 p-4 sm:px-5">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Device map</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {visibleDeviceCount} of {deviceCount} devices shown
              {lastUpdated ? ` · Updated ${lastUpdated.toLocaleTimeString()}` : ''}
            </p>
          </div>
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            <label className="relative min-w-[12rem] flex-1 sm:w-56 sm:flex-none">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search name, IP, or subnet"
                aria-label="Search devices by name, IP, or subnet"
                className="w-full rounded-xl border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-sky-400 focus:ring-2 focus:ring-sky-100"
              />
            </label>
            <select
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
              aria-label="Filter devices by status"
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 outline-none focus:border-sky-400 focus:ring-2 focus:ring-sky-100"
            >
              <option value="ALL">All statuses</option>
              <option value="UP">Online</option>
              <option value="DOWN">Offline</option>
              <option value="UNKNOWN">Unknown</option>
            </select>
          </div>
        </div>

        {error && (
          <div role="alert" className="mx-4 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 sm:mx-5">
            <span>{error}</span>
            <button type="button" onClick={fetchTopology} className="font-semibold underline underline-offset-2">
              Try again
            </button>
          </div>
        )}

        <div className="relative h-[28rem] shrink-0 bg-slate-50">
          <ReactFlow
            nodes={visibleNodes}
            edges={[]}
            onNodesChange={onNodesChange}
            nodeTypes={nodeTypes}
            onNodeClick={onNodeClick}
            style={{ height: '100%', width: '100%' }}
            defaultViewport={{ x: 24, y: 72, zoom: 0.75 }}
            minZoom={0.25}
            maxZoom={1.5}
            className="bg-slate-50"
          >
            <Background color="#cbd5e1" gap={22} size={1} />
            <Controls
              position="bottom-left"
              showFitView={false}
              showInteractive={false}
              className="!m-4 !overflow-hidden !rounded-xl !border !border-slate-200 !bg-white !shadow-md"
            />
            <MiniMap
              position="bottom-right"
              pannable
              zoomable
              nodeColor={(node) => {
                if (node.data?.kind !== 'device') return '#cbd5e1';
                const status = normalizeStatus(node.data?.status);
                return status === 'UP' ? '#10b981' : status === 'DOWN' ? '#f43f5e' : '#f59e0b';
              }}
              maskColor="rgba(241, 245, 249, 0.72)"
              className="!mb-4 !mr-4 !overflow-hidden !rounded-xl !border !border-slate-200 !bg-white !shadow-md"
            />
            <Panel position="top-left" className="!m-4">
              <div className="rounded-xl border border-slate-200 bg-white/95 px-3 py-2 text-[11px] font-medium text-slate-600 shadow-sm backdrop-blur">
                Unverified links are intentionally hidden
              </div>
            </Panel>
            <Panel position="top-right" className="!m-4">
              <FitViewButton nodes={visibleNodes} />
            </Panel>
            <FitViewOnFilterChange
              nodes={visibleNodes}
              isFiltered={Boolean(query.trim() || statusFilter !== 'ALL')}
            />
          </ReactFlow>

          {loading && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-slate-50/90 backdrop-blur-[2px]">
              <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
                <RefreshCw className="h-5 w-5 animate-spin text-sky-700" />
                <span className="text-sm font-semibold text-slate-700">Loading network devices…</span>
              </div>
            </div>
          )}

          {!loading && !error && visibleDeviceCount === 0 && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-slate-50/90 p-6">
              <div className="max-w-sm text-center">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-slate-400 shadow-sm ring-1 ring-slate-200">
                  <Search className="h-5 w-5" />
                </div>
                <h3 className="mt-4 font-bold text-slate-900">
                  {deviceCount === 0 ? 'No devices to display' : 'No matching devices'}
                </h3>
                <p className="mt-1 text-sm text-slate-500">
                  {deviceCount === 0
                    ? 'Approved monitored devices will appear here when available.'
                    : 'Try a different search or status filter.'}
                </p>
              </div>
            </div>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 sm:px-5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs font-medium text-slate-600">
            {Object.entries(STATUS_STYLES).map(([status, style]) => (
              <span key={status} className="inline-flex items-center gap-1.5">
                <span className={clsx('h-2 w-2 rounded-full', style.dot)} />
                {style.label}
              </span>
            ))}
          </div>
          <p className="text-xs text-slate-400">Drag to pan · scroll to zoom · select a device for details</p>
        </footer>
      </section>
    </div>
  );
};

export default NetworkMap;
