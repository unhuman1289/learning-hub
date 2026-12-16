export type LocalFractionExercise = {id:string;left:readonly [number,number];right:readonly [number,number]};

/** No free-text interpretation or external evaluation; all three structured components must be correct. */
export function gradeLocalFractionReview(exercise:LocalFractionExercise, left:unknown, right:unknown, relation:unknown) {
  if (!Number.isInteger(left) || !Number.isInteger(right) || !['<','=','>'].includes(String(relation))) return;
  const [a,b]=exercise.left, [c,d]=exercise.right;
  const first=a*d, second=c*b;
  const comparison=first<second?'<':first>second?'>':'=';
  return {correct:left===first && right===second && relation===comparison};
}
