const names = new Map(Object.entries({
  lathe: '数控车床', mill: '铣床', grinder: '磨床', five_axis: '五轴加工中心',
  quality: '质检工位', assembly: '装配工位', cut: '切削设备', 'cnc-mill': '数控铣床',
  drill: '钻床', weld: '焊接设备', 'qa71-cut': '测试切削设备（71）', 'qa72-cut': '测试切削设备（72）',
}));

export function typeName(code: string) {
  return names.get(code.toLowerCase()) ?? code;
}

// Preserve the stored identifier for exact scheduling matches.
export function typeLabel(code: string, types: string[]) {
  const name = typeName(code);
  return types.some(t => t !== code && typeName(t) === name) ? name + '（' + code + '）' : name;
}

export function typeCode(input: string, types: string[]) {
  const value = input.trim();
  return types.find(t => typeLabel(t, types) === value)
    ?? [...names].find(([,name]) => name === value)?.[0] ?? value;
}
