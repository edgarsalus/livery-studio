// Closest ray hit. With the car's BVH (three-mesh-bvh) "first hit only" stops at the nearest triangle instead of
// collecting and sorting every hit along the ray, so it gives the same answer much faster.
export function firstHit(raycaster, objects) {
  raycaster.firstHitOnly = true;
  return raycaster.intersectObjects(objects, false)[0];
}
