import { readFileSync } from 'node:fs';

const { principles, looks, problems } = JSON.parse(
  readFileSync(new URL('../agent/grades.json', import.meta.url), 'utf8')
);

export const index = {
  looks: looks.map(({id, name, when}) => ({id, name, when})),
  issues: problems.map(p => p.name)
};

export function grade(look, issues = []) {
  if (look === undefined && !issues.length) return index;
  const key = (look ?? 'natural').trim().toLowerCase();
  const selected = looks.find(item => item.id === key || item.name === key);
  if (!selected) throw Error('未知配方，请使用以下名称：' + index.looks.map(x => x.name).join('、'));
  const fixes = [...new Set(issues)].map(name => {
    const problem = problems.find(x => x.name === name);
    if (!problem) throw Error('未知问题，请使用以下名称：' + index.issues.join('、'));
    return problem;
  });
  return { principles, look: selected, fixes };
}

export const labels = {
  when:'适用画面', inspect:'看图', whiteBalance:'白平衡', tone:'明暗',
  color:'色彩', local:'局部精修', stop:'验收与回退'
};

export function formatGrade(plan) {
  if (!plan.look) return [
    ...plan.looks.map(x => x.id+'  '+x.name+' · '+x.when),
    '', '可附加问题　'+plan.issues.join('、')
  ].join('\n');
  const { look, fixes } = plan;
  return [
    look.name+' / '+look.id, ...plan.principles, '',
    ...Object.entries(labels).map(([k,label]) => label+'　'+look[k]),
    ...fixes.map(x => x.name+'　'+x.action)
  ].join('\n');
}
