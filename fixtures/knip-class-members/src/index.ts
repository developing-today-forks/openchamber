import { useRef } from 'react';
import { Service } from './service';

const service = new Service();
console.log(service.usedMethod());

function RefConsumer() {
  const reference = useRef(new Service());
  return reference.current.usedThroughRef();
}
console.log(RefConsumer);
