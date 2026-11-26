const NODE_WIDTH = 220;
const COLUMN_GAP = 30;
const ROW_GAP = 165;
const DEVICE_COLUMNS = 3;
const MIN_GROUP_WIDTH = DEVICE_COLUMNS * (NODE_WIDTH + COLUMN_GAP) - COLUMN_GAP;

const getId = (value) => {
  if (value && typeof value === 'object') return value._id || value.id || null;
  return value || null;
};

const ipv4ToNumber = (address) => {
  const octets = address?.split('.');
  if (!octets || octets.length !== 4) return null;

  let value = 0;
  for (const octet of octets) {
    if (!/^\d{1,3}$/.test(octet)) return null;
    const number = Number(octet);
    if (number > 255) return null;
    value = (value * 256) + number;
  }
  return value;
};

const getCidrPrefix = (cidr) => {
  const [address, prefixText] = (cidr || '').split('/');
  const network = ipv4ToNumber(address);
  const prefix = Number(prefixText);
  if (network === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;

  return { network, prefix };
};

const isInSubnet = (ipAddress, subnet) => {
  const ip = ipv4ToNumber(ipAddress);
  const cidr = getCidrPrefix(subnet?.cidr);
  if (ip === null || !cidr) return false;
  const mask = cidr.prefix === 0 ? 0 : (0xffffffff << (32 - cidr.prefix)) >>> 0;
  return (ip & mask) === (cidr.network & mask);
};

const resolveSubnet = (device, subnets, subnetsById) => {
  const subnetId = getId(device.subnet);
  if (subnetId && subnetsById.has(String(subnetId))) {
    return subnetsById.get(String(subnetId));
  }

  if (subnetId) return { _id: String(subnetId), name: 'Unknown subnet', cidr: '' };

  return subnets
    .filter((subnet) => isInSubnet(device.ipAddress, subnet))
    .sort((left, right) => (
      (getCidrPrefix(right.cidr)?.prefix || 0) - (getCidrPrefix(left.cidr)?.prefix || 0)
    ))[0] || null;
};

const makeDeviceNode = (device, position, groupId, isDefaultGateway = false) => ({
  id: String(device._id),
  type: 'custom',
  position,
  zIndex: 1,
  data: {
    kind: 'device',
    groupId,
    label: device.name,
    ip: device.ipAddress,
    status: device.status,
    type: device.type,
    location: device.location,
    id: device._id,
    isDefaultGateway,
  },
});

export function createTopologyNodes(devices, subnets = []) {
  const subnetsById = new Map(subnets
    .map((subnet) => [getId(subnet), subnet])
    .filter(([id]) => id)
    .map(([id, subnet]) => [String(id), subnet]));
  const groups = new Map();

  devices.forEach((device) => {
    const subnet = resolveSubnet(device, subnets, subnetsById);
    const key = subnet
      ? `subnet-${getId(subnet) || subnet.cidr || 'unknown'}`
      : 'unassigned-subnet';
    const group = groups.get(key) || { subnet, devices: [] };
    group.devices.push(device);
    groups.set(key, group);
  });

  const sortedGroups = [...groups.entries()].sort(([, left], [, right]) => {
    if (!left.subnet) return 1;
    if (!right.subnet) return -1;
    return `${left.subnet.name || ''} ${left.subnet.cidr || ''}`
      .localeCompare(`${right.subnet.name || ''} ${right.subnet.cidr || ''}`);
  });

  const nodes = [];
  let groupTop = 0;

  sortedGroups.forEach(([groupId, group]) => {
    const sortedDevices = [...group.devices].sort((left, right) => (
      `${left.name || ''} ${left.ipAddress || ''}`
        .localeCompare(`${right.name || ''} ${right.ipAddress || ''}`)
    ));
    const gatewayIps = [...new Set(
      sortedDevices.map((device) => device.gateway?.trim()).filter(Boolean),
    )].filter((ip) => !group.subnet?.cidr || isInSubnet(ip, group.subnet));
    const devicesByIp = new Map(sortedDevices.map((device) => [device.ipAddress, device]));
    const gateways = gatewayIps.map((ip) => ({
      ip,
      device: devicesByIp.get(ip) || null,
    }));
    const gatewayDeviceIds = new Set(
      gateways.filter((gateway) => gateway.device).map((gateway) => String(gateway.device._id)),
    );
    const subnetDevices = sortedDevices.filter((device) => !gatewayDeviceIds.has(String(device._id)));
    const columns = Math.min(DEVICE_COLUMNS, Math.max(1, Math.ceil(Math.sqrt(subnetDevices.length))));
    const groupWidth = Math.max(
      MIN_GROUP_WIDTH,
      gateways.length * (NODE_WIDTH + COLUMN_GAP) - COLUMN_GAP,
    );
    const rows = Math.ceil(subnetDevices.length / columns);
    const groupHeight = 226 + (rows * ROW_GAP) + 22;
    const title = group.subnet?.name || 'Subnet not assigned';
    const gatewayCount = Math.max(1, gateways.length);
    const gatewayWidth = gatewayCount * NODE_WIDTH + (gatewayCount - 1) * COLUMN_GAP;
    const gatewayLeft = (groupWidth - gatewayWidth) / 2;

    nodes.push({
      id: `${groupId}-frame`,
      type: 'subnetFrame',
      position: { x: 0, y: groupTop },
      zIndex: 0,
      draggable: false,
      selectable: false,
      connectable: false,
      data: { kind: 'frame', groupId },
      style: { width: groupWidth, height: groupHeight },
    });
    nodes.push({
      id: `${groupId}-header`,
      type: 'custom',
      position: { x: 0, y: groupTop + 12 },
      zIndex: 1,
      draggable: false,
      selectable: false,
      connectable: false,
      data: {
        kind: 'subnet',
        groupId,
        label: title,
        cidr: group.subnet?.cidr || '',
        deviceCount: group.devices.length,
        groupWidth,
      },
    });

    const displayedGateways = gateways.length ? gateways : [{ ip: null, device: null }];
    displayedGateways.forEach((gateway, index) => {
      const position = {
        x: gatewayLeft + (index * (NODE_WIDTH + COLUMN_GAP)),
        y: groupTop + 82,
      };
      if (gateway.device) {
        nodes.push(makeDeviceNode(gateway.device, position, groupId, true));
      } else {
        nodes.push({
          id: `${groupId}-gateway-${index}`,
          type: 'custom',
          position,
          zIndex: 1,
          data: {
            kind: 'gateway',
            groupId,
            label: 'Default gateway',
            ip: gateway.ip,
            type: 'gateway',
            status: 'UNKNOWN',
            gatewayKnown: Boolean(gateway.ip),
          },
        });
      }
    });

    const deviceWidth = columns * NODE_WIDTH + (columns - 1) * COLUMN_GAP;
    const deviceLeft = (groupWidth - deviceWidth) / 2;
    subnetDevices.forEach((device, index) => {
      const node = makeDeviceNode(device, {
        x: deviceLeft + ((index % columns) * (NODE_WIDTH + COLUMN_GAP)),
        y: groupTop + 226 + (Math.floor(index / columns) * ROW_GAP),
      }, groupId);
      nodes.push(node);
    });

    groupTop += groupHeight + 36;
  });

  return nodes;
}

export function filterTopologyNodes(nodes, query, statusFilter) {
  const normalizedQuery = query.trim().toLowerCase();
  const headers = nodes.filter((node) => node.data.kind === 'subnet');
  const gatewayTextByGroup = new Map();
  nodes
    .filter((node) => node.data.kind === 'gateway' || node.data.isDefaultGateway)
    .forEach((node) => {
      const current = gatewayTextByGroup.get(node.data.groupId) || '';
      gatewayTextByGroup.set(
        node.data.groupId,
        `${current} Default gateway ${node.data.ip || ''}`,
      );
    });
  const groupMatches = new Set(
    headers.filter((node) => {
      if (!normalizedQuery) return false;
      const searchableText = [
        node.data.label,
        node.data.cidr,
        gatewayTextByGroup.get(node.data.groupId),
      ].filter(Boolean).join(' ').toLowerCase();
      return searchableText.includes(normalizedQuery);
    }).map((node) => node.data.groupId),
  );
  const visibleDevices = nodes.filter((node) => {
    if (node.data.kind !== 'device') return false;
    const status = ['UP', 'DOWN', 'UNKNOWN'].includes(node.data.status)
      ? node.data.status
      : 'UNKNOWN';
    const matchesStatus = statusFilter === 'ALL' || status === statusFilter;
    const searchableText = [
      node.data.label,
      node.data.ip,
      node.data.type,
      node.data.location,
    ].filter(Boolean).join(' ').toLowerCase();
    return matchesStatus && (
      !normalizedQuery
      || searchableText.includes(normalizedQuery)
      || groupMatches.has(node.data.groupId)
    );
  });
  const visibleGroupIds = new Set(visibleDevices.map((node) => node.data.groupId));

  return nodes.filter((node) => (
    node.data.kind === 'device'
      ? visibleDevices.includes(node)
      : visibleGroupIds.has(node.data.groupId)
  ));
}
